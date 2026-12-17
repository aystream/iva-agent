"""Repair the pinned Telegram tool source contract through public registration APIs.

Remove the nullable-signature repair when telegram-mcp declares its optional None
defaults as nullable types. Remove account preflight when its handlers expose
Unknown account errors directly. The upstream boundary tests detect those changes.
No JSON Schema default is interpreted as permission to accept null.
Tracking: https://github.com/smixs/iva-agent/issues/271 and /issues/248.

Arguments a model gets wrong in a known way are adapted after FastMCP validation,
only in the fields they belong to: "null" text in an optional field, an account
label invented for a one-session proxy, a public t.me link in an id field
(issues 248 and 281). Message text and search queries keep their links.
"""
import asyncio
import inspect
import os
import re
import secrets
import sys
import tempfile
import time
from functools import wraps
from pathlib import Path

# Output cap for oversized Telegram reads (list_messages, list_chats, search_*).
# Keeps one noisy chat pull from flooding the model context window while saving
# the full payload to a private file the model can inspect with read_file/grep.
DEFAULT_MAX_OUTPUT_CHARS = 16_000
DEFAULT_TOOL_TIMEOUT_SECONDS = 90.0
SLOW_TOOL_LOG_SECONDS = 15.0
MAX_SPILL_FILES = 50
SPILL_MAX_AGE_SECONDS = 24 * 60 * 60
OUTPUT_CAP_HEADER = "x-iva-output-cap"
_TRUTHY_HEADER_VALUES = frozenset({"1", "true", "yes", "on"})
_FALSY_HEADER_VALUES = frozenset({"0", "false", "no", "off"})
_SAFE_NAME_RE = re.compile(r"[^a-zA-Z0-9_.-]+")

# Non-idempotent / side-effectful Telegram tools: never tell the model to blindly
# retry on timeout (the request may already have reached Telegram), and allow extra
# time for media uploads.
WRITE_TOOLS = frozenset({
    "send_message",
    "reply_to_message",
    "edit_message",
    "delete_message",
    "forward_message",
    "forward_messages",
    "send_file",
    "send_voice",
    "send_reaction",
    "create_group",
    "create_channel",
    "invite_to_group",
    "join_chat_by_link",
    "leave_chat",
    "pin_message",
    "unpin_message",
    "block_user",
    "unblock_user",
    "add_contact",
    "delete_contact",
    "update_profile",
    "create_poll",
    "mark_as_read",
})
UPLOAD_WRITE_TOOLS = frozenset({"send_file", "send_voice"})

# The parameters upstream's @validate_id accepts as an integer id or a username.
ENTITY_FIELDS = frozenset({
    "allow_users", "channel", "chat_id", "contact_id", "disallow_users",
    "from_chat_id", "group_id", "to_chat_id", "user_id", "user_ids",
})
# A model that cannot send null writes it as text; in an optional field it is not a value.
NULL_TEXTS = ("null", '"null"')
# t.me/<name>, t.me/s/<name> and links to its posts; invite and t.me/c/ links do not match.
PUBLIC_LINK = re.compile(
    r"(?:https?://)?(?:www\.)?(?:t|telegram)\.me/(?:s/)?@?([a-z][a-z0-9_]{4,})(?:/\d+){0,2}/?(?:\?\S*)?",
    re.IGNORECASE,
)
# t.me paths that open a Telegram service, never a chat.
SERVICE_PATHS = frozenset({
    "addemoji", "addlist", "addstickers", "addtheme", "boost", "confirmphone", "contact",
    "giftcode", "invoice", "joinchat", "login", "proxy", "setlanguage", "share", "socks",
})


async def install_tool_contracts(
    mcp,
    functions,
    account_lookup,
    *,
    max_output_chars=None,
    output_dir=None,
    tool_timeout_seconds=None,
    slow_log_seconds: float = SLOW_TOOL_LOG_SECONDS,
    require_cap_header: bool = False,
):
    """Keep the same server/client and re-register only exposed Telegram functions.

    The userbot formerly omitted every top-level null before FastMCP validation.
    Instead fix plain optional source annotations with a None default: calling the
    Python function with that None is identical to its default. Required fields,
    nested models, already-nullable annotations and return types are untouched.
    """
    nullable = {}
    accounts = []
    capped = []
    limit = resolve_max_output_chars(max_output_chars)
    timeout = resolve_tool_timeout_seconds(tool_timeout_seconds)
    if output_dir is not None:
        existing_dir = Path(output_dir)
        if existing_dir.is_dir():
            _prune_spill_files(existing_dir, time.time())
    primitive_types = {str: "string", int: "integer", bool: "boolean", dict: "object"}
    for tool in await mcp.list_tools():
        fn = functions.get(tool.name)
        if not callable(fn):
            continue
        signature = inspect.signature(fn, eval_str=True)
        properties = tool.inputSchema.get("properties", {})
        required = tool.inputSchema.get("required", [])
        fields = [
            parameter.name
            for parameter in signature.parameters.values()
            if parameter.default is None
            and parameter.annotation in primitive_types
            and parameter.name not in required
            and properties.get(parameter.name, {}).get("type")
            == primitive_types[parameter.annotation]
        ]
        optional = [
            parameter.name
            for parameter in signature.parameters.values()
            if parameter.default is None and parameter.name in properties
        ]
        entities = [name for name in signature.parameters if name in ENTITY_FIELDS and name in properties]
        check_account = "account" in signature.parameters and "account" in properties
        if not optional and not entities and not check_account and limit <= 0 and timeout <= 0:
            continue
        repaired = signature.replace(parameters=[
            parameter.replace(annotation=parameter.annotation | None)
            if parameter.name in fields else parameter
            for parameter in signature.parameters.values()
        ])
        wrapped = _contract_function(
            fn,
            repaired,
            account_lookup,
            check_account,
            optional,
            entities,
            mcp=mcp,
            tool_name=tool.name,
            max_output_chars=limit,
            output_dir=output_dir,
            tool_timeout_seconds=timeout,
            slow_log_seconds=slow_log_seconds,
            require_cap_header=require_cap_header,
        )
        mcp.remove_tool(tool.name)
        mcp.add_tool(
            wrapped,
            name=tool.name,
            title=tool.title,
            description=tool.description,
            annotations=tool.annotations,
            icons=tool.icons,
            meta=tool.meta,
            structured_output=tool.outputSchema is not None,
        )
        if fields:
            nullable[tool.name] = fields
        if check_account:
            accounts.append(tool.name)
        if limit > 0:
            capped.append(tool.name)
    return {"nullable": nullable, "accounts": accounts, "capped": capped}


def resolve_max_output_chars(override=None) -> int:
    """Resolve the per-call output cap from an explicit override or env."""
    if override is not None:
        return int(override)
    raw = (os.getenv("TELEGRAM_USERBOT_MAX_OUTPUT_CHARS") or "").strip()
    if not raw:
        return DEFAULT_MAX_OUTPUT_CHARS
    try:
        return int(raw)
    except ValueError:
        return DEFAULT_MAX_OUTPUT_CHARS


def resolve_tool_timeout_seconds(override=None) -> float:
    """Resolve the per-call MCP tool timeout in seconds (<= 0 disables)."""
    if override is not None:
        return float(override)
    raw = (os.getenv("TELEGRAM_USERBOT_TOOL_TIMEOUT_SECONDS") or "").strip()
    if not raw:
        return DEFAULT_TOOL_TIMEOUT_SECONDS
    try:
        return float(raw)
    except ValueError:
        return DEFAULT_TOOL_TIMEOUT_SECONDS


def _spill_directory(output_dir: Path | str | None) -> Path | None:
    candidate = (
        Path(output_dir)
        if output_dir is not None
        else Path(tempfile.gettempdir()) / "iva-userbot-outputs"
    )
    try:
        candidate.mkdir(parents=True, mode=0o700, exist_ok=True)
        return candidate.resolve()
    except OSError:
        return None


def _prune_spill_files(directory: Path, now: float) -> None:
    try:
        entries = [
            (item.stat().st_mtime, item)
            for item in directory.iterdir()
            if item.is_file() and item.suffix == ".txt"
        ]
    except OSError:
        return
    entries.sort(key=lambda pair: pair[0], reverse=True)
    for index, (mtime, item) in enumerate(entries):
        if index >= MAX_SPILL_FILES or (now - mtime) > SPILL_MAX_AGE_SECONDS:
            try:
                item.unlink(missing_ok=True)
            except OSError:
                pass


def _save_full_output(tool_name: str, text: str, output_dir: Path | str | None) -> Path | None:
    directory = _spill_directory(output_dir)
    if directory is None:
        return None
    now = time.time()
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(now))
    safe_tool = _SAFE_NAME_RE.sub("_", tool_name).strip("_") or "tool"
    target = directory / f"{safe_tool}-{stamp}-{secrets.token_hex(4)}.txt"
    try:
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(text)
        except Exception:
            try:
                target.unlink(missing_ok=True)
            except OSError:
                pass
            raise
        _prune_spill_files(directory, now)
        return target
    except OSError:
        return None


def cap_tool_output(
    tool_name: str,
    result,
    *,
    max_chars: int = DEFAULT_MAX_OUTPUT_CHARS,
    output_dir: Path | str | None = None,
):
    """Bound oversized string tool outputs and spill the full payload to a private file."""
    if not isinstance(result, str) or max_chars <= 0 or len(result) <= max_chars:
        return result
    total_chars = len(result)
    total_lines = result.count("\n") + 1
    saved = _save_full_output(tool_name, result, output_dir)
    if saved is not None:
        file_hint = f" Full output saved to: {saved}."
        tail_hint = "Narrow limit/date/search_query or read the saved file with read_file (offset/limit) / grep."
    else:
        file_hint = " Full output not saved."
        tail_hint = "Narrow limit/date/search_query to retrieve the rest."
    sample_footer = (
        f"\n\n[TRUNCATED by telegram-userbot: shown {total_chars}/{total_chars} chars "
        f"({total_lines}/{total_lines} lines), truncated=true.{file_hint} {tail_hint}]"
    )
    body_budget = max_chars - len(sample_footer)
    if body_budget <= 0:
        return (
            f"[TRUNCATED by telegram-userbot: shown 0/{total_chars} chars "
            f"(0/{total_lines} lines), truncated=true.{file_hint} {tail_hint}]"
        )
    cut = result.rfind("\n", int(body_budget * 0.8), body_budget + 1)
    head = result[:cut] if cut > 0 else result[:body_budget]
    shown_chars = len(head)
    shown_lines = head.count("\n") + 1 if head else 0
    footer = (
        f"\n\n[TRUNCATED by telegram-userbot: shown {shown_chars}/{total_chars} chars "
        f"({shown_lines}/{total_lines} lines), truncated=true.{file_hint} {tail_hint}]"
    )
    return head + footer


def _request_output_cap_enabled(mcp, *, require_cap_header: bool) -> bool:
    """Apply LLM output capping only to opted-in callers when serving shared HTTP MCP.

    Programmatic clients (proactive precheck, export scripts) parse full JSON and do
    not send `x-iva-output-cap: 1`. The agent MCP connection opts in via that header.
    `TELEGRAM_USERBOT_CAP_ALL=1` restores legacy global capping if explicitly requested.
    """
    cap_all = (os.getenv("TELEGRAM_USERBOT_CAP_ALL") or "").strip().lower()
    if cap_all in _TRUTHY_HEADER_VALUES:
        return True
    headers = None
    get_context = getattr(mcp, "get_context", None)
    if callable(get_context):
        try:
            ctx = get_context()
            request_context = getattr(ctx, "request_context", None)
            request = getattr(request_context, "request", None)
            headers = getattr(request, "headers", None)
        except Exception:  # noqa: BLE001
            headers = None
    if headers is not None:
        raw = headers.get(OUTPUT_CAP_HEADER)
        if raw is None and isinstance(headers, dict):
            for key, value in headers.items():
                if str(key).lower() == OUTPUT_CAP_HEADER:
                    raw = value
                    break
        if raw is not None:
            normalized = str(raw).strip().lower()
            if normalized in _TRUTHY_HEADER_VALUES:
                return True
            if normalized in _FALSY_HEADER_VALUES:
                return False
    return not require_cap_header


def _contract_function(
    fn,
    signature,
    account_lookup,
    check_account,
    optional,
    entities,
    *,
    mcp=None,
    tool_name: str = "tool",
    max_output_chars: int = DEFAULT_MAX_OUTPUT_CHARS,
    output_dir=None,
    tool_timeout_seconds: float = DEFAULT_TOOL_TIMEOUT_SECONDS,
    slow_log_seconds: float = SLOW_TOOL_LOG_SECONDS,
    require_cap_header: bool = False,
):
    """Preserve the function's guards, context injection and output conversion."""
    @wraps(fn)
    async def call(*args, **kwargs):
        for name in optional:
            if isinstance(kwargs.get(name), str) and kwargs[name] in NULL_TEXTS:
                kwargs[name] = None
        for name in entities:
            if name in kwargs:
                kwargs[name] = _entity(kwargs[name])
        if check_account and kwargs.get("account") is not None:
            kwargs["account"] = _known_account(kwargs["account"], account_lookup)
        started = time.monotonic()
        result = fn(*args, **kwargs)
        if inspect.isawaitable(result):
            if tool_timeout_seconds > 0:
                effective_timeout = (
                    tool_timeout_seconds * 2.0
                    if tool_name in UPLOAD_WRITE_TOOLS
                    else tool_timeout_seconds
                )
                try:
                    resolved = await asyncio.wait_for(result, timeout=effective_timeout)
                except asyncio.TimeoutError:
                    elapsed = time.monotonic() - started
                    print(
                        f"telegram-userbot: tool {tool_name} timed out after {elapsed:.1f}s",
                        file=sys.stderr,
                    )
                    if tool_name in WRITE_TOOLS:
                        raise TimeoutError(
                            f"telegram-userbot write tool '{tool_name}' timed out after {elapsed:.1f}s — "
                            "the action MAY already have reached Telegram. Do NOT blindly retry; "
                            "first inspect get_history/list_messages before resending or inform the owner."
                        ) from None
                    raise TimeoutError(
                        f"telegram-userbot tool '{tool_name}' timed out after {elapsed:.1f}s "
                        "(possible Telegram/network stall). Retry once with a smaller limit or inform the owner."
                    ) from None
            else:
                resolved = await result
        else:
            resolved = result
        elapsed = time.monotonic() - started
        if slow_log_seconds > 0 and elapsed >= slow_log_seconds:
            print(
                f"telegram-userbot: slow tool {tool_name} finished in {elapsed:.1f}s",
                file=sys.stderr,
            )
        if not _request_output_cap_enabled(mcp, require_cap_header=require_cap_header):
            return resolved
        return cap_tool_output(
            tool_name,
            resolved,
            max_chars=max_output_chars,
            output_dir=output_dir,
        )

    call.__signature__ = signature
    call.__annotations__ = {
        parameter.name: parameter.annotation
        for parameter in signature.parameters.values()
    }
    call.__annotations__["return"] = signature.return_annotation
    return call


def _known_account(account, account_lookup):
    """Keep a configured account; with one session, an invented label means that session.

    A supported lookup of the existing client, never another session. With several
    accounts let FastMCP return its normal isError result before the handler masks
    Unknown account as GEN-ERR. None preserves upstream read-only fanout, and the
    lookup resolves None only when exactly one account exists.
    """
    try:
        account_lookup(account)
    except ValueError as unknown:
        try:
            account_lookup(None)
        except ValueError:
            raise unknown from None
        return None
    return account


def _entity(value):
    """Name the chat of a public t.me link as @name, the form upstream accepts."""
    if isinstance(value, list):
        return [_entity(item) for item in value]
    if isinstance(value, str):
        match = PUBLIC_LINK.fullmatch(value.strip())
        if match and match.group(1).lower() not in SERVICE_PATHS:
            return "@" + match.group(1)
    return value
