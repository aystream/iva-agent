"""Unit tests for telegram-userbot output capping and core tool profile."""
import asyncio
import os
import stat
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from serve import CORE_EXPOSED_TOOLS, _client_supports_roots, _prune_to_core_tools
from tool_contracts import (
    DEFAULT_MAX_OUTPUT_CHARS,
    DEFAULT_TOOL_TIMEOUT_SECONDS,
    MAX_SPILL_FILES,
    cap_tool_output,
    install_tool_contracts,
    resolve_max_output_chars,
    resolve_tool_timeout_seconds,
)


class _FakeMcp:
    def __init__(self, tools, headers=None):
        self._tools = {tool.name: tool for tool in tools}
        self._fns = {}
        self.headers = headers

    def get_context(self):
        if self.headers is None:
            return SimpleNamespace(request_context=None)
        return SimpleNamespace(
            request_context=SimpleNamespace(request=SimpleNamespace(headers=self.headers))
        )

    async def list_tools(self):
        return list(self._tools.values())

    def remove_tool(self, name):
        self._tools.pop(name, None)
        self._fns.pop(name, None)

    def add_tool(self, fn, *, name, **meta):
        self._fns[name] = fn
        self._tools[name] = SimpleNamespace(name=name, **meta)

    async def call(self, name, **kwargs):
        return await self._fns[name](**kwargs)


class OutputBudgetTest(unittest.IsolatedAsyncioTestCase):
    def test_short_and_non_string_outputs_pass_unchanged(self):
        with tempfile.TemporaryDirectory() as tmp:
            short = "hello world"
            self.assertEqual(
                cap_tool_output("list_messages", short, max_chars=100, output_dir=tmp),
                short,
            )
            payload = {"messages": [1, 2, 3]}
            self.assertIs(
                cap_tool_output("list_messages", payload, max_chars=10, output_dir=tmp),
                payload,
            )
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_oversized_output_is_capped_and_spilled_to_private_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            lines = [f"[{i:04d}] message payload line content" for i in range(1200)]
            big = "\n".join(lines)
            self.assertGreater(len(big), DEFAULT_MAX_OUTPUT_CHARS)

            capped = cap_tool_output(
                "list_messages",
                big,
                max_chars=DEFAULT_MAX_OUTPUT_CHARS,
                output_dir=tmp,
            )
            self.assertLessEqual(len(capped), DEFAULT_MAX_OUTPUT_CHARS)
            self.assertIn("TRUNCATED by telegram-userbot:", capped)
            self.assertIn("truncated=true", capped)
            self.assertIn(f"/{len(big)} chars", capped)
            self.assertIn("Full output saved to:", capped)

            spills = list(Path(tmp).glob("list_messages-*.txt"))
            self.assertEqual(len(spills), 1)
            self.assertEqual(spills[0].read_text(encoding="utf-8"), big)
            mode = stat.S_IMODE(spills[0].stat().st_mode)
            self.assertEqual(mode & 0o077, 0, f"spill file must be private, got {oct(mode)}")

    def test_cap_can_be_disabled_or_configured_by_env(self):
        with patch.dict(os.environ, {"TELEGRAM_USERBOT_MAX_OUTPUT_CHARS": "2048"}):
            self.assertEqual(resolve_max_output_chars(), 2048)
        with patch.dict(os.environ, {"TELEGRAM_USERBOT_MAX_OUTPUT_CHARS": "bad"}):
            self.assertEqual(resolve_max_output_chars(), DEFAULT_MAX_OUTPUT_CHARS)
        big = "x" * 50_000
        self.assertEqual(cap_tool_output("list_messages", big, max_chars=0), big)

    def test_spill_directory_prunes_old_entries(self):
        with tempfile.TemporaryDirectory() as tmp:
            big = "a" * 2000
            for _ in range(MAX_SPILL_FILES + 5):
                cap_tool_output("search_messages", big, max_chars=500, output_dir=tmp)
            spills = list(Path(tmp).glob("search_messages-*.txt"))
            self.assertLessEqual(len(spills), MAX_SPILL_FILES)

    async def test_install_tool_contracts_wraps_output_budget(self):
        with tempfile.TemporaryDirectory() as tmp:
            def list_messages(chat_id: str, limit: int = 100) -> str:
                return "\n".join(f"msg {i} in {chat_id}" for i in range(limit))

            descriptor = SimpleNamespace(
                name="list_messages",
                title=None,
                description="List messages",
                annotations=None,
                icons=None,
                meta=None,
                outputSchema=None,
                inputSchema={"properties": {"chat_id": {"type": "string"}, "limit": {"type": "integer"}}, "required": ["chat_id"]},
            )
            mcp = _FakeMcp([descriptor])
            result = await install_tool_contracts(
                mcp,
                {"list_messages": list_messages},
                lambda _: None,
                max_output_chars=600,
                output_dir=tmp,
            )
            self.assertIn("list_messages", result["capped"])
            out = await mcp.call("list_messages", chat_id="https://t.me/example_news", limit=200)
            self.assertLessEqual(len(out), 600)
            self.assertIn("@example_news", out)
            self.assertIn("TRUNCATED by telegram-userbot:", out)

    def test_tiny_max_chars_still_emits_truncation_marker_and_file_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            big = "line\n" * 200
            capped = cap_tool_output("list_messages", big, max_chars=80, output_dir=tmp)
            self.assertIn("TRUNCATED by telegram-userbot:", capped)
            self.assertIn("truncated=true", capped)
            self.assertIn("Full output saved to:", capped)
            self.assertEqual(len(list(Path(tmp).glob("list_messages-*.txt"))), 1)

    def test_unwritable_spill_dir_reports_not_saved(self):
        with tempfile.TemporaryDirectory() as tmp:
            blocker = Path(tmp) / "not-a-dir"
            blocker.write_text("file", encoding="utf-8")
            big = "line\n" * 400
            capped = cap_tool_output("list_messages", big, max_chars=600, output_dir=blocker)
            self.assertIn("Full output not saved.", capped)
            self.assertNotIn("read the saved file", capped)

    async def test_install_tool_contracts_prunes_stale_spills_on_startup(self):
        with tempfile.TemporaryDirectory() as tmp:
            stale = Path(tmp) / "list_messages-20200101T000000Z-deadbeef.txt"
            stale.write_text("old transcript", encoding="utf-8")
            os.utime(stale, (1_000_000_000, 1_000_000_000))
            mcp = _FakeMcp([])
            await install_tool_contracts(mcp, {}, lambda _: None, output_dir=tmp)
            self.assertFalse(stale.exists(), "stale spill file must be pruned at startup")

    def test_prune_to_core_tools_keeps_only_curated_subset(self):
        fake_names = [
            "list_messages",
            "list_chats",
            "list_folders",
            "list_topics",
            "get_message_link",
            "search_contacts",
            "forward_messages",
            "edit_message",
            "delete_message",
            "send_voice",
            "create_channel",
            "promote_admin",
            "delete_account_stickers",
        ]
        mcp = _FakeMcp([SimpleNamespace(name=n) for n in fake_names])
        removed = _prune_to_core_tools(mcp)
        self.assertEqual(
            set(removed),
            {"create_channel", "promote_admin", "delete_account_stickers"},
        )
        remaining = set(mcp._tools.keys())
        self.assertEqual(
            remaining,
            {
                "list_messages",
                "list_chats",
                "list_folders",
                "list_topics",
                "get_message_link",
                "search_contacts",
                "forward_messages",
                "edit_message",
                "delete_message",
                "send_voice",
            },
        )
        self.assertTrue(remaining.issubset(CORE_EXPOSED_TOOLS))
        self.assertNotIn("get_dialogs_json", CORE_EXPOSED_TOOLS)

    def test_resolve_tool_timeout_seconds(self) -> None:
        self.assertEqual(resolve_tool_timeout_seconds(30), 30.0)
        prev = os.environ.get("TELEGRAM_USERBOT_TOOL_TIMEOUT_SECONDS")
        try:
            os.environ["TELEGRAM_USERBOT_TOOL_TIMEOUT_SECONDS"] = "45"
            self.assertEqual(resolve_tool_timeout_seconds(), 45.0)
            os.environ["TELEGRAM_USERBOT_TOOL_TIMEOUT_SECONDS"] = "0"
            self.assertEqual(resolve_tool_timeout_seconds(), 0.0)
            os.environ["TELEGRAM_USERBOT_TOOL_TIMEOUT_SECONDS"] = "not-a-number"
            self.assertEqual(resolve_tool_timeout_seconds(), DEFAULT_TOOL_TIMEOUT_SECONDS)
        finally:
            if prev is None:
                os.environ.pop("TELEGRAM_USERBOT_TOOL_TIMEOUT_SECONDS", None)
            else:
                os.environ["TELEGRAM_USERBOT_TOOL_TIMEOUT_SECONDS"] = prev

    def test_tool_timeout_raises_clear_error_and_logs(self) -> None:
        import io
        from contextlib import redirect_stderr

        async def stalled_tool() -> str:
            await asyncio.sleep(0.5)
            return "never"

        async def slow_tool() -> str:
            await asyncio.sleep(0.03)
            return "ok"

        mcp = _FakeMcp(
            [
                SimpleNamespace(
                    name="list_messages",
                    title=None,
                    description="List messages",
                    inputSchema={"properties": {}, "required": []},
                    annotations=None,
                    icons=None,
                    meta=None,
                    outputSchema=None,
                ),
                SimpleNamespace(
                    name="get_history",
                    title=None,
                    description="Get history",
                    inputSchema={"properties": {}, "required": []},
                    annotations=None,
                    icons=None,
                    meta=None,
                    outputSchema=None,
                ),
            ]
        )

        async def run() -> tuple[str, str]:
            await install_tool_contracts(
                mcp,
                {"list_messages": stalled_tool, "get_history": slow_tool},
                lambda _account: None,
                tool_timeout_seconds=0.12,
                slow_log_seconds=0.015,
            )
            buf = io.StringIO()
            with redirect_stderr(buf):
                with self.assertRaises(TimeoutError) as ctx:
                    await mcp._fns["list_messages"]()
                ok_res = await mcp._fns["get_history"]()
            return f"{ctx.exception}\n{ok_res}", buf.getvalue()

        msg, err_log = asyncio.run(run())
        self.assertIn("list_messages", msg)
        self.assertIn("timed out", msg)
        self.assertIn("ok", msg)
        self.assertIn("tool list_messages timed out", err_log)
        self.assertIn("slow tool get_history finished", err_log)

    async def test_write_tool_timeout_forbids_blind_retry_and_uploads_get_double_budget(self):
        async def stalled_send() -> str:
            await asyncio.sleep(0.5)
            return "sent"

        async def slow_upload() -> str:
            await asyncio.sleep(0.16)
            return "uploaded"

        mcp = _FakeMcp(
            [
                SimpleNamespace(
                    name="send_message",
                    title=None,
                    description="Send message",
                    inputSchema={"properties": {}, "required": []},
                    annotations=None,
                    icons=None,
                    meta=None,
                    outputSchema=None,
                ),
                SimpleNamespace(
                    name="send_file",
                    title=None,
                    description="Send file",
                    inputSchema={"properties": {}, "required": []},
                    annotations=None,
                    icons=None,
                    meta=None,
                    outputSchema=None,
                ),
            ]
        )
        await install_tool_contracts(
            mcp,
            {"send_message": stalled_send, "send_file": slow_upload},
            lambda _account: None,
            tool_timeout_seconds=0.12,
            slow_log_seconds=0,
        )
        with self.assertRaises(TimeoutError) as ctx:
            await mcp._fns["send_message"]()
        self.assertIn("Do NOT blindly retry", str(ctx.exception))
        self.assertIn("get_history/list_messages", str(ctx.exception))
        self.assertNotIn("Retry once", str(ctx.exception))
        # send_file receives 2x timeout (0.24s) so a 0.16s upload finishes cleanly.
        self.assertEqual(await mcp._fns["send_file"](), "uploaded")

    async def test_require_cap_header_skips_scripts_and_caps_agent_requests(self):
        with tempfile.TemporaryDirectory() as tmp:
            payload = '{"results": [' + ",".join(f'{{"id": {i}, "text": "hello"}}' for i in range(120)) + "]}"
            self.assertGreater(len(payload), 600)

            def get_history(chat_id: int, limit: int = 100) -> str:
                return payload

            descriptor = SimpleNamespace(
                name="get_history",
                title=None,
                description="Get history",
                annotations=None,
                icons=None,
                meta=None,
                outputSchema=None,
                inputSchema={"properties": {"chat_id": {"type": "integer"}, "limit": {"type": "integer"}}, "required": ["chat_id"]},
            )
            mcp = _FakeMcp([descriptor], headers={})
            await install_tool_contracts(
                mcp,
                {"get_history": get_history},
                lambda _: None,
                max_output_chars=600,
                output_dir=tmp,
                require_cap_header=True,
            )

            # Programmatic caller without x-iva-output-cap gets full valid JSON and creates no spill file.
            uncapped = await mcp.call("get_history", chat_id=123, limit=100)
            self.assertEqual(uncapped, payload)
            self.assertEqual(list(Path(tmp).glob("*.txt")), [])

            # Explicit opt-out header also stays uncapped.
            mcp.headers = {"x-iva-output-cap": "0"}
            uncapped_zero = await mcp.call("get_history", chat_id=123, limit=100)
            self.assertEqual(uncapped_zero, payload)

            # Agent MCP connection sends x-iva-output-cap: 1 and gets capped output + private spill file.
            mcp.headers = {"X-Iva-Output-Cap": "1"}
            capped = await mcp.call("get_history", chat_id=123, limit=100)
            self.assertLessEqual(len(capped), 600)
            self.assertIn("TRUNCATED by telegram-userbot:", capped)
            self.assertEqual(len(list(Path(tmp).glob("get_history-*.txt"))), 1)

            # Legacy TELEGRAM_USERBOT_CAP_ALL=1 caps even without header.
            mcp.headers = {}
            with patch.dict(os.environ, {"TELEGRAM_USERBOT_CAP_ALL": "1"}):
                forced = await mcp.call("get_history", chat_id=123, limit=100)
                self.assertLessEqual(len(forced), 600)
                self.assertIn("TRUNCATED by telegram-userbot:", forced)

    def test_client_supports_roots_guard(self):
        # Legacy test stubs without check_client_capability keep default True.
        self.assertTrue(_client_supports_roots(SimpleNamespace(session=SimpleNamespace())))
        # Sessions initialized without roots capability return False to avoid deadlock.
        no_roots = SimpleNamespace(
            session=SimpleNamespace(
                check_client_capability=lambda _cap: False,
                _client_params=SimpleNamespace(capabilities=SimpleNamespace(roots=None)),
            )
        )
        self.assertFalse(_client_supports_roots(no_roots))
        # Sessions advertising roots capability return True.
        with_roots = SimpleNamespace(
            session=SimpleNamespace(
                check_client_capability=lambda _cap: True,
                _client_params=SimpleNamespace(capabilities=SimpleNamespace(roots=object())),
            )
        )
        self.assertTrue(_client_supports_roots(with_roots))


if __name__ == "__main__":
    unittest.main()
