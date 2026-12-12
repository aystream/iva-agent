import assert from "node:assert/strict";
import test from "node:test";
import {
  extractMemoryUsed,
  parseTelegramDelivery,
  parseTelegramDirectives,
} from "./telegram-delivery.ts";

void test("a reply uses ordinary delivery unless it begins with the quiet marker", () => {
  assert.deepEqual(parseTelegramDelivery("Готово"), {
    text: "Готово",
    silent: false,
  });
  assert.deepEqual(parseTelegramDelivery("Текст\n<!-- iva:silent -->"), {
    text: "Текст\n<!-- iva:silent -->",
    silent: false,
  });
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

void test("extractMemoryUsed returns null when the tag is absent", () => {
  assert.deepEqual(extractMemoryUsed("Просто ответ"), {
    text: "Просто ответ",
    memoryUsed: null,
  });
});

void test("extractMemoryUsed strips closed and unclosed tags and deduplicates refs", () => {
  assert.deepEqual(
    extractMemoryUsed(
      "Настройка на порту 8091.\n<memory-used>cards/projects/gigaam.md, cards/notes/a.md; cards/projects/gigaam.md</memory-used>",
    ),
    {
      text: "Настройка на порту 8091.",
      memoryUsed: ["cards/projects/gigaam.md", "cards/notes/a.md"],
    },
  );
  assert.deepEqual(extractMemoryUsed("Ответ\n<memory-used></memory-used>"), {
    text: "Ответ",
    memoryUsed: [],
  });
  assert.deepEqual(
    extractMemoryUsed(
      "Ответ во время стрима\n<memory-used>cards/a.md\ncards/b",
    ),
    {
      text: "Ответ во время стрима",
      memoryUsed: [],
    },
  );
});

void test("parseTelegramDirectives extracts valid reactions and normalizes VS16", () => {
  assert.deepEqual(
    parseTelegramDirectives("<telegram-reaction>👍</telegram-reaction>"),
    {
      text: "",
      silent: false,
      reaction: "👍",
      memoryUsed: null,
    },
  );
  assert.deepEqual(
    parseTelegramDirectives("<telegram-reaction>❤</telegram-reaction>"),
    {
      text: "",
      silent: false,
      reaction: "❤️",
      memoryUsed: null,
    },
  );
  // Unsupported emoji degrades to plain emoji text so no raw tag leaks.
  assert.deepEqual(
    parseTelegramDirectives("<telegram-reaction>🚀</telegram-reaction>"),
    {
      text: "🚀",
      silent: false,
      reaction: null,
      memoryUsed: null,
    },
  );
});

void test("parseTelegramDirectives strips mixed reaction tags and combines all directives", () => {
  assert.deepEqual(
    parseTelegramDirectives(
      "Принято! <telegram-reaction>👍</telegram-reaction>",
    ),
    {
      text: "Принято!",
      silent: false,
      reaction: null,
      memoryUsed: null,
    },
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
  assert.deepEqual(parseTelegramDirectives("Текст <telegram-reaction>👍"), {
    text: "Текст",
    silent: false,
    reaction: null,
    memoryUsed: null,
  });
});
