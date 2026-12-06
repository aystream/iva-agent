/* eslint-disable @typescript-eslint/require-await -- Model doubles implement the SDK Promise interface. */
// Граница с eve: проход свёртки перед шагом не теряет вопросы пользователя.
// Хвост держится только пока умещается рядом с головой пересказа; всё, что не
// умещается, уходит в старшую часть — и пересказчик её видит. Приёмка T90
// поймала потерю: крупный multipart-вопрос text+image молча выпадал, а
// возобновление реплеило прежний строковый вопрос (16.11.2026).
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import fc from "fast-check";
import {
  compactMessages,
  shouldCompact,
} from "../node_modules/eve/dist/src/harness/compaction.js";
import {
  clipHeadTail,
  createCompactionPrompt,
} from "../node_modules/eve/dist/src/harness/compaction-prompt.js";
import { estimateTokens } from "../node_modules/eve/dist/src/harness/token-estimate.js";

const CONFIG = {
  threshold: 104_857,
  recentWindowTokens: 20_000,
  summaryMaxOutputTokens: 8_192,
};

const summarizer = (
  summary: string,
  finishReason: "stop" | "length" = "stop",
) =>
  new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: summary }],
      finishReason: { unified: finishReason, raw: finishReason },
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 },
      },
      warnings: [],
    }),
  });

void test("свёртка кириллицы: обрезка должна укладываться в порог по счётчику модели", async () => {
  const text =
    "Прочитай записи инструмента и проверь, какие задачи остались открыты. ";
  const measured: ModelMessage[] = [
    { role: "user", content: text.repeat(70) },
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "read-1",
          toolName: "read",
          input: {},
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "read-1",
          toolName: "read",
          output: { type: "text", value: text.repeat(85) },
        },
      ],
    },
  ];
  const messages: ModelMessage[] = [
    ...measured,
    { role: "user", content: "Что осталось?" },
  ];
  const config = {
    threshold: 2_500,
    recentWindowTokens: 100,
    summaryMaxOutputTokens: 100,
  };
  // Simulate a provider whose measured Cyrillic prompt is larger than the character estimate.
  const usage = {
    ...config,
    lastKnownPromptMessageCount: measured.length,
    lastKnownInputTokens: Math.ceil(estimateTokens(measured) * 1.6),
  };
  assert.ok(shouldCompact(messages, usage), "исходный вход выше порога");

  const model = summarizer("Проверены открытые задачи.");
  const capped = await compactMessages(messages, model, config);
  assert.ok(
    capped && capped.some((message) => message.role === "tool"),
    "эвристика сохранила tool-result",
  );
  assert.equal(
    shouldCompact(capped, config),
    false,
    "по знакам/4 обрезка влезает",
  );
  assert.equal(
    model.doGenerateCalls.length,
    0,
    "без замера обрезка обходится без пересказа",
  );

  const higherThreshold = { ...usage, threshold: 4_000 };
  assert.ok(
    shouldCompact(messages, higherThreshold),
    "обрезка нужна и при большем пороге",
  );
  assert.deepEqual(
    await compactMessages(messages, model, higherThreshold),
    capped,
  );
  assert.equal(
    model.doGenerateCalls.length,
    0,
    "достаточная обрезка обходится без пересказа",
  );

  const result = await compactMessages(messages, model, usage);
  assert.equal(
    model.doGenerateCalls.length,
    1,
    "обрезки недостаточно при замере модели",
  );
  assert.ok(
    result?.some((message) => message.content === "Проверены открытые задачи."),
  );
  assert.deepEqual(result?.at(-1), messages.at(-1));
});

void test("свёртка крупного multipart-вопроса: запрос виден пересказчику и остаётся в истории", async () => {
  const model = summarizer("Old answer summarized.");
  const messages: ModelMessage[] = [
    { role: "user", content: "OLD_QUESTION" },
    { role: "assistant", content: "older answer ".repeat(40_000) },
    {
      role: "user",
      content: [
        { type: "text", text: "LATEST_MULTIPART_REQUEST: describe this image" },
        {
          type: "image",
          image: `data:image/jpeg;base64,${"A".repeat(600_000)}`,
          mediaType: "image/jpeg",
        },
      ],
    },
  ];

  const result = await compactMessages(messages, model, CONFIG);

  assert.ok(result !== null, "свёртка принята");
  assert.equal(model.doGenerateCalls.length, 1, "один вызов пересказа");
  const summaryPrompt = JSON.stringify(model.doGenerateCalls[0]?.prompt);
  const replacement = JSON.stringify(result);
  assert.ok(
    summaryPrompt.includes("LATEST_MULTIPART_REQUEST"),
    "пересказчик видел последний запрос",
  );
  assert.ok(
    summaryPrompt.includes("image/jpeg"),
    "вложение оставило след в транскрипте пересказа",
  );
  assert.ok(
    replacement.includes("LATEST_MULTIPART_REQUEST"),
    "запрос остался в истории отрисованным реплеем",
  );
  assert.ok(
    !replacement.includes("A".repeat(600_000)),
    "base64 не вернулся в историю",
  );
  assert.ok(
    !replacement.includes("OLD_QUESTION"),
    "прежний вопрос не реплеится вместо нового",
  );
});

void test("сокращение хвоста: вытесненный вопрос попадает в пересказ, последний остаётся дословно", async () => {
  const model = summarizer("Earlier questions summarized.");
  const earliest = `EARLIEST_QUESTION ${"x".repeat(400_000)}`;
  const messages: ModelMessage[] = [
    { role: "user", content: earliest },
    { role: "assistant", content: "answer one" },
    { role: "user", content: `MIDDLE_QUESTION ${"y".repeat(60_000)}` },
    { role: "assistant", content: "answer two" },
    { role: "user", content: "LATEST_QUESTION" },
  ];

  const result = await compactMessages(messages, model, CONFIG);

  assert.ok(result !== null, "свёртка принята");
  assert.equal(model.doGenerateCalls.length, 1, "один вызов пересказа");
  const summaryPrompt = JSON.stringify(model.doGenerateCalls[0]?.prompt);
  const replacement = JSON.stringify(result);
  assert.ok(
    summaryPrompt.includes("EARLIEST_QUESTION"),
    "вытесненный из хвоста вопрос представлен в пересказе",
  );
  assert.ok(
    replacement.includes("MIDDLE_QUESTION"),
    "средний вопрос остался дословно",
  );
  assert.ok(
    replacement.includes("LATEST_QUESTION"),
    "последний вопрос остался дословно",
  );
  assert.ok(
    !replacement.includes(earliest),
    "тело вытесненного вопроса не удерживается целиком",
  );
});

const LONE_SURROGATE =
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u;

void test("пустой или обрезанный по length пересказ отвергается без изменения истории", async () => {
  const messages: ModelMessage[] = [
    { role: "user", content: `OLD_START ${"context ".repeat(60_000)}` },
    { role: "assistant", content: "old reply" },
    { role: "user", content: "LATEST_QUESTION" },
  ];
  const snapshot = structuredClone(messages);

  for (const [label, model] of [
    ["empty", summarizer("")],
    ["whitespace", summarizer(" \n\t ")],
    ["length-truncated", summarizer("Partial summary cut off", "length")],
  ] as const) {
    const result = await compactMessages(messages, model, CONFIG);
    assert.equal(result, null, `${label}: пересказ должен быть отклонён`);
    assert.equal(model.doGenerateCalls.length, 1, `${label}: один вызов`);
    assert.deepEqual(
      messages,
      snapshot,
      `${label}: исходная история не тронута`,
    );
  }
});

void test("обрезка длинного вывода инструмента сохраняет начало, конец и не рвёт суррогатные пары", async () => {
  const emojiOutput = `HEAD_START ${"😀".repeat(1_500)} exitCode: 1 TAIL_ERROR`;
  const messages: ModelMessage[] = [
    { role: "user", content: "Запусти проверку" },
    {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "c1", toolName: "bash", input: {} },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "c1",
          toolName: "bash",
          output: { type: "text", value: emojiOutput },
        },
      ],
    },
    { role: "assistant", content: "упало" },
    { role: "user", content: "что в логе?" },
  ];

  const model = summarizer("Unused summary.");
  const result = await compactMessages(messages, model, {
    threshold: 100_000,
    recentWindowTokens: 50,
    summaryMaxOutputTokens: 1_000,
  });
  assert.ok(result !== null, "эвристическая обрезка прошла");
  assert.equal(model.doGenerateCalls.length, 0, "LLM не вызывался");
  const toolMessage = result.find((m) => m.role === "tool");
  assert.ok(toolMessage && Array.isArray(toolMessage.content));
  const part = toolMessage.content[0] as { output?: { value?: string } };
  const capped = part.output?.value ?? "";
  assert.ok(capped.includes("HEAD_START"), "начало сохранено");
  assert.ok(capped.includes("TAIL_ERROR"), "конец с ошибкой сохранён");
  assert.ok(capped.includes("chars omitted"), "пометка пропуска присутствует");
  assert.equal(capped.isWellFormed(), true, "нет одиночных суррогатов");
  assert.doesNotMatch(capped, LONE_SURROGATE);

  const prompt = createCompactionPrompt({
    messages,
    previousCheckpoint: undefined,
    transcriptBudgetTokens: 1_000,
  });
  assert.ok(prompt.prompt.includes("TAIL_ERROR"), "транскрипт сохраняет хвост");
  assert.equal(prompt.prompt.isWellFormed(), true, "транскрипт well-formed");
});

void test("повторная эвристическая обрезка tool-result идемпотентна за 4 прохода подряд", async () => {
  const multiline = Array.from(
    { length: 200 },
    (_, i) => `line ${i}: "quoted\\path" payload`,
  ).join("\n");
  let current: ModelMessage[] = [
    { role: "user", content: "Посмотри логи" },
    {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "c1", toolName: "bash", input: {} },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "c1",
          toolName: "bash",
          output: { type: "text", value: multiline },
        },
      ],
    },
    { role: "assistant", content: "готово" },
    { role: "user", content: "итог?" },
  ];

  const model = summarizer("Unused summary.");
  const cfg = {
    threshold: 100_000,
    recentWindowTokens: 50,
    summaryMaxOutputTokens: 1_000,
  };
  let firstValue = "";
  for (let pass = 1; pass <= 4; pass++) {
    const next = await compactMessages(current, model, cfg);
    assert.ok(next !== null, `проход ${pass} вернул сообщения`);
    assert.equal(model.doGenerateCalls.length, 0, "LLM не вызывался");
    const toolMessage = next.find((m) => m.role === "tool");
    assert.ok(toolMessage && Array.isArray(toolMessage.content));
    const part = toolMessage.content[0] as { output?: { value?: string } };
    const value = part.output?.value ?? "";
    assert.equal(
      value.split("[Truncated by eve:").length - 1,
      1,
      `проход ${pass}: ровно одна пометка обрезки`,
    );
    if (pass === 1) firstValue = value;
    else
      assert.equal(
        value,
        firstValue,
        `проход ${pass} байт-в-байт совпадает с первым`,
      );
    current = next;
  }
});

const CLIP_SEED = 20261206;

void test(`clipHeadTail: длина <= limit и валидный UTF-16 на любых строках (fast-check seed ${CLIP_SEED})`, () => {
  const chunkArb = fc.oneof(
    fc.string({ minLength: 0, maxLength: 40 }),
    fc.constantFrom("😀", "🧪", "👨‍👩‍👧‍👦", "Привет", "\\u001b", "\n\t  "),
  );
  fc.assert(
    fc.property(
      fc
        .array(chunkArb, { minLength: 1, maxLength: 80 })
        .map((xs) => xs.join("")),
      fc.integer({ min: 0, max: 300 }),
      fc.boolean(),
      (input, limit, normalizeWhitespace) => {
        const clipped = clipHeadTail(input, limit, { normalizeWhitespace });
        assert.ok(
          clipped.length <= limit,
          `length ${clipped.length} > limit ${limit}`,
        );
        assert.equal(clipped.isWellFormed(), true, "lone surrogate produced");
        assert.doesNotMatch(clipped, LONE_SURROGATE);
      },
    ),
    { seed: CLIP_SEED, numRuns: 300 },
  );
});
