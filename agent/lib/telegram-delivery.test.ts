import assert from "node:assert/strict";
import test from "node:test";
import { outcomeFromFinalText } from "eve/client";
import {
  extractMemoryUsed,
  parseTelegramDelivery,
  parseTelegramDirectives,
  parseTelegramQuiet,
  stripTelegramControlTags,
} from "./telegram-delivery.ts";

void test("a reply without a marker uses ordinary delivery", () => {
  assert.deepEqual(parseTelegramDelivery("Готово"), {
    text: "Готово",
    silent: false,
  });
});

void test("prefixed iva:none keeps only the internal note in the turn outcome", () => {
  const message = `Проверяю данные.\nСверяю результаты.${"\n".repeat(9)}<!-- iva:none -->\nИзменений нет.`;
  assert.deepEqual(outcomeFromFinalText(message), { kind: "none", note: "Изменений нет." });
  assert.deepEqual(parseTelegramQuiet(message), { quiet: true, note: "Изменений нет." });
  assert.equal(parseTelegramDelivery(message).text, "");
});

void test("prefixed iva:silent delivers only the reply without sound", () => {
  for (const prefix of ["Текст\n", "Текст\r\n  ", "Текст"]) {
    const message = `${prefix}<!-- iva:silent -->\r\nГотово`;
    assert.deepEqual(parseTelegramDelivery(message), { text: "Готово", silent: true });
    const outcome = outcomeFromFinalText(message);
    assert.equal(outcome.kind, "text");
    assert.deepEqual(parseTelegramDelivery(outcome.text), { text: "Готово", silent: true });
  }
  assert.deepEqual(parseTelegramDelivery("Текст\n<!-- iva:silent -->"), {
    text: "",
    silent: true,
  });
});

void test("a required chat reply strips a leading none but never sends a prefixed note", () => {
  const chat = { requireChatReply: true };
  assert.equal(parseTelegramDelivery("<!-- iva:none -->\nОтвет", chat).text, "Ответ");
  assert.equal(parseTelegramDelivery("Текст\n<!-- iva:none -->\nДля журнала", chat).text, "");
});

void test("iva:none takes precedence over silent delivery", () => {
  const message = "<!-- iva:silent -->\nТекст\n<!-- iva:none -->\nДля журнала";
  assert.equal(parseTelegramDelivery(message).text, "");
  assert.deepEqual(outcomeFromFinalText(message), { kind: "none", note: "Для журнала" });
});

void test("the quiet marker is removed from the first line", () => {
  for (const lineBreak of ["\n", "\r\n"]) {
    assert.deepEqual(
      parseTelegramDelivery(`<!-- iva:silent -->${lineBreak}Готово`),
      {
        text: "Готово",
        silent: true,
      },
    );
  }
});

void test("extractMemoryUsed strips closed and unclosed tags and deduplicates refs", () => {
  assert.deepEqual(extractMemoryUsed("Просто ответ"), {
    text: "Просто ответ",
    memoryUsed: null,
  });
  assert.deepEqual(
    extractMemoryUsed(
      "Порт 8091.\n<memory-used>cards/projects/gigaam.md, cards/notes/a.md; cards/projects/gigaam.md</memory-used>",
    ),
    {
      text: "Порт 8091.",
      memoryUsed: ["cards/projects/gigaam.md", "cards/notes/a.md"],
    },
  );
  assert.deepEqual(extractMemoryUsed("Ответ\n<memory-used></memory-used>"), {
    text: "Ответ",
    memoryUsed: [],
  });
  assert.deepEqual(
    extractMemoryUsed("Ответ\n<memory-used>cards/a.md, cards/b"),
    {
      text: "Ответ",
      memoryUsed: [],
    },
  );
  // Буквальное упоминание <memory-used> в середине текста не должно обрезать последующие строки.
  assert.deepEqual(
    extractMemoryUsed("Тег <memory-used> служебный.\nОстальной ответ."),
    {
      text: "Тег <memory-used> служебный.\nОстальной ответ.",
      memoryUsed: [],
    },
  );
});

void test("parseTelegramDirectives handles reactions, Bot API canonical emoji, fallbacks, and directive order", () => {
  assert.deepEqual(
    parseTelegramDirectives("<telegram-reaction>👍</telegram-reaction>"),
    { text: "", silent: false, reaction: "👍", memoryUsed: null },
  );
  assert.deepEqual(
    parseTelegramDirectives("<telegram-reaction>❤️</telegram-reaction>"),
    { text: "", silent: false, reaction: "❤", memoryUsed: null },
  );
  assert.deepEqual(
    parseTelegramDirectives("<telegram-reaction>❤</telegram-reaction>"),
    { text: "", silent: false, reaction: "❤", memoryUsed: null },
  );
  assert.deepEqual(
    parseTelegramDirectives("<telegram-reaction>🚀</telegram-reaction>"),
    { text: "🚀", silent: false, reaction: null, memoryUsed: null },
  );
  assert.deepEqual(
    parseTelegramDirectives(
      "Принято! <telegram-reaction>👍</telegram-reaction>",
    ),
    { text: "Принято!", silent: false, reaction: null, memoryUsed: null },
  );
  assert.deepEqual(
    parseTelegramDirectives(
      "<!-- iva:silent -->\n<telegram-reaction>👌</telegram-reaction>\n<memory-used>cards/notes/ok.md</memory-used>",
    ),
    {
      text: "",
      silent: true,
      reaction: "👌",
      memoryUsed: ["cards/notes/ok.md"],
    },
  );
  // <memory-used> перед <!-- iva:none --> не ломает requireChatReply и не теряет телеметрию.
  assert.deepEqual(
    parseTelegramDirectives(
      "<memory-used>cards/a.md</memory-used>\n<!-- iva:none -->\nОтвет",
      { requireChatReply: true },
    ),
    {
      text: "Ответ",
      silent: false,
      reaction: null,
      memoryUsed: ["cards/a.md"],
    },
  );
  // stripTelegramControlTags не трогает буквальный <!-- iva:none --> в постах Outbox.
  assert.deepEqual(
    stripTelegramControlTags(
      "Пост <!-- iva:none -->\n<memory-used>cards/a.md</memory-used>",
    ),
    {
      text: "Пост <!-- iva:none -->",
      reaction: null,
      memoryUsed: ["cards/a.md"],
    },
  );
});
