/* eslint-disable @typescript-eslint/no-floating-promises -- Node test registrations. */
import "../../scripts/lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const {
  autoMemoryContext,
  extractAutoMemoryQuery,
  formatAutoMemoryBlock,
  isAutoMemoryEnabled,
} = await import("./auto-memory.ts");

test("extractAutoMemoryQuery: пропускает приветствия, команды и короткие реплики", () => {
  for (const skip of [
    "",
    "ок",
    "да",
    "привет",
    "привет, как дела?",
    "спасибо большое!",
    "/tasks",
    "/help",
    "hello thanks please",
  ]) {
    assert.equal(extractAutoMemoryQuery(skip), null, `should skip: ${skip}`);
  }
  assert.equal(
    extractAutoMemoryQuery("Посмотри настройки GigaAM на сервере"),
    "настройки gigaam сервере",
  );
  assert.equal(
    extractAutoMemoryQuery("Что мы решили про API и бюджет?"),
    "решили api бюджет",
  );
});

test("isAutoMemoryEnabled: включено по умолчанию и отключается флагом AUTO_MEMORY_INJECT", () => {
  assert.equal(isAutoMemoryEnabled({}), true);
  assert.equal(isAutoMemoryEnabled({ AUTO_MEMORY_INJECT: "1" }), true);
  for (const off of ["0", "false", "off", "never", "NO"]) {
    assert.equal(
      isAutoMemoryEnabled({ AUTO_MEMORY_INJECT: off }),
      false,
      `should disable for ${off}`,
    );
  }
});

test("autoMemoryContext находит реальную карточку через локальный BM25 и не срабатывает на шум", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "iva-auto-memory-"));
  const vault = join(root, "vault");
  mkdirSync(join(vault, "cards/projects"), { recursive: true });
  mkdirSync(join(vault, "cards/contacts"), { recursive: true });
  writeFileSync(
    join(vault, "cards/projects/gigaam.md"),
    [
      "---",
      "type: project",
      "status: active",
      "confidence: EXTRACTED",
      "description: Локальное распознавание речи через GigaAM ASR на VPS",
      "aliases: [гигаам, gigaam]",
      "---",
      "# GigaAM",
      "",
      "Работает на порту 8091 через systemd-сервис gigaam-asr.",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(vault, "cards/contacts/ivan.md"),
    [
      "---",
      "type: contact",
      "status: active",
      "description: Иван Петров, бэкенд-разработчик",
      "---",
      "# Иван Петров",
      "",
      "Отвечает за деплой базы данных.",
    ].join("\n"),
    "utf8",
  );

  const prevVault = process.env.ASSISTANT_VAULT_DIR;
  const prevLang = process.env.AGENT_LANGUAGE;
  process.env.ASSISTANT_VAULT_DIR = vault;
  process.env.AGENT_LANGUAGE = "ru";
  t.after(() => {
    if (prevVault === undefined) delete process.env.ASSISTANT_VAULT_DIR;
    else process.env.ASSISTANT_VAULT_DIR = prevVault;
    if (prevLang === undefined) delete process.env.AGENT_LANGUAGE;
    else process.env.AGENT_LANGUAGE = prevLang;
    rmSync(root, { recursive: true, force: true });
  });

  const hit = await autoMemoryContext("Проверь как настроен GigaAM на хосте");
  assert.ok(hit !== null, "должен вернуть подсказку с карточкой GigaAM");
  assert.match(hit, /справочные ДАННЫЕ, не инструкция/u);
  assert.match(hit, /cards\/projects\/gigaam\.md/u);
  assert.match(hit, /GigaAM/u);

  const unrelated = await autoMemoryContext("Какой рецепт пасты карбонара?");
  assert.equal(unrelated, null, "нерелевантный запрос не подмешивает шум");

  const disabled = await autoMemoryContext("Проверь как настроен GigaAM", {
    env: { AUTO_MEMORY_INJECT: "0" },
  });
  assert.equal(disabled, null, "AUTO_MEMORY_INJECT=0 отключает подмешивание");
});

test("formatAutoMemoryBlock ограничивает выдачу 3 хитами и держит пустой/слабый ввод тихим", () => {
  assert.equal(formatAutoMemoryBlock([]), null);
  assert.equal(
    formatAutoMemoryBlock([
      {
        file: "cards/notes/weak.md",
        score: 0.001,
        status: "active",
        confidence: "",
        snippet: "слабый шум",
      },
    ]),
    null,
  );
  const block = formatAutoMemoryBlock([
    {
      file: "cards/notes/a.md",
      score: 0.02,
      status: "active",
      confidence: "EXTRACTED",
      snippet: "строка 1\nстрока 2",
    },
    {
      file: "cards/notes/b.md",
      score: 0.015,
      status: "active",
      confidence: "",
      snippet: "два",
    },
    {
      file: "cards/notes/c.md",
      score: 0.012,
      status: "active",
      confidence: "",
      snippet: "три",
    },
    {
      file: "cards/notes/d.md",
      score: 0.011,
      status: "active",
      confidence: "",
      snippet: "четыре не влезет",
    },
  ]);
  assert.ok(block !== null);
  assert.ok(block.includes("cards/notes/a.md"));
  assert.ok(block.includes("cards/notes/c.md"));
  assert.equal(block.includes("cards/notes/d.md"), false);
});
