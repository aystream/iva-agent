import { NONE_MARKER, SILENT_MARKER, turnMarker } from "eve/core/turn-outcome";

const MEMORY_USED_TAG = /<memory-used>([\s\S]*?)<\/memory-used>/giu;
const MEMORY_USED_UNCLOSED = /<memory-used>[^\n]*$/iu;
const REACTION_EXACT =
  /^<telegram-reaction>\s*([^<\s]{1,16})\s*<\/telegram-reaction>$/iu;
const REACTION_ANY = /<telegram-reaction>([\s\S]*?)<\/telegram-reaction>/giu;
const REACTION_UNCLOSED = /<telegram-reaction>[^\n]*$/iu;

const MAX_MEMORY_USED_REFS = 10;
const MAX_MEMORY_USED_REF_LEN = 200;

/** Стандартный набор эмодзи-реакций Telegram Bot API `ReactionTypeEmoji` (канонические формы без VS16). */
export const TELEGRAM_REACTION_EMOJI: ReadonlySet<string> = new Set([
  "👍",
  "👎",
  "❤",
  "🔥",
  "🥰",
  "👏",
  "😁",
  "🤔",
  "🤯",
  "😱",
  "🤬",
  "😢",
  "🎉",
  "🤩",
  "🤮",
  "💩",
  "🙏",
  "👌",
  "🕊",
  "🤡",
  "🥱",
  "🥴",
  "😍",
  "🐳",
  "❤‍🔥",
  "🌚",
  "🌭",
  "💯",
  "🤣",
  "⚡",
  "🍌",
  "🏆",
  "💔",
  "🤨",
  "😐",
  "🍓",
  "🍾",
  "💋",
  "🖕",
  "😈",
  "😴",
  "😭",
  "🤓",
  "👻",
  "👨‍💻",
  "👀",
  "🎃",
  "🙈",
  "😇",
  "😨",
  "🤝",
  "✍",
  "🤗",
  "🫡",
  "🎅",
  "🎄",
  "☃",
  "💅",
  "🤪",
  "🗿",
  "🆒",
  "💘",
  "🙉",
  "🦄",
  "😘",
  "💊",
  "🙊",
  "😎",
  "👾",
  "🤷‍♂",
  "🤷",
  "🤷‍♀",
  "😡",
]);

function normalizeReactionEmoji(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (TELEGRAM_REACTION_EMOJI.has(trimmed)) return trimmed;
  const withoutVs16 = trimmed.replaceAll("\uFE0F", "");
  if (TELEGRAM_REACTION_EMOJI.has(withoutVs16)) return withoutVs16;
  return null;
}

/**
 * Вырезает служебный тег `<memory-used>…</memory-used>` (включая оборванный в конце)
 * и возвращает список упомянутых путей карточек.
 */
export function extractMemoryUsed(message: string): {
  text: string;
  memoryUsed: readonly string[] | null;
} {
  if (!/<memory-used>/iu.test(message)) {
    return { text: message, memoryUsed: null };
  }
  const refs: string[] = [];
  const seen = new Set<string>();
  const collect = (rawBody: string) => {
    for (const part of rawBody.split(/[\n,;]+/u)) {
      const cleaned = part.trim().slice(0, MAX_MEMORY_USED_REF_LEN);
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      refs.push(cleaned);
      if (refs.length >= MAX_MEMORY_USED_REFS) break;
    }
  };
  let text = message.replace(MEMORY_USED_TAG, (_m, body: string) => {
    collect(body);
    return "";
  });
  text = text.replace(MEMORY_USED_UNCLOSED, "");
  text = text.replace(/[ \t]+\n/gu, "\n").trim();
  return { text, memoryUsed: refs };
}

export type TelegramDirectives = {
  readonly text: string;
  readonly silent: boolean;
  readonly reaction: string | null;
  readonly memoryUsed: readonly string[] | null;
};

function extractReactionTag(text: string): {
  readonly text: string;
  readonly reaction: string | null;
} {
  const trimmed = text.trim();
  const exact = REACTION_EXACT.exec(trimmed);
  if (exact) {
    const valid = normalizeReactionEmoji(exact[1]);
    if (valid) return { text: "", reaction: valid };
    return { text: exact[1].trim(), reaction: null };
  }

  if (!/<telegram-reaction>/iu.test(text)) {
    return { text, reaction: null };
  }

  let fallbackEmoji = "";
  let stripped = text.replace(REACTION_ANY, (_m, body: string) => {
    if (!fallbackEmoji) fallbackEmoji = body.trim();
    return "";
  });
  stripped = stripped.replace(REACTION_UNCLOSED, "").trim();
  if (!stripped && fallbackEmoji) {
    const valid = normalizeReactionEmoji(fallbackEmoji);
    if (valid) return { text: "", reaction: valid };
    return { text: fallbackEmoji, reaction: null };
  }
  return { text: stripped, reaction: null };
}

/**
 * Вырезает только служебные теги `<memory-used>` и `<telegram-reaction>` без разбора
 * маркеров хода (`<!-- iva:none -->` / `<!-- iva:silent -->`): используется на шве Outbox,
 * чтобы защитить любые пути доставки (включая `iva post` и cron), не обнуляя произвольные
 * тексты с буквальными HTML-комментариями.
 */
export function stripTelegramControlTags(message: string): {
  readonly text: string;
  readonly reaction: string | null;
  readonly memoryUsed: readonly string[] | null;
} {
  const { text: afterMemory, memoryUsed } = extractMemoryUsed(message);
  const { text, reaction } = extractReactionTag(afterMemory);
  return { text, reaction, memoryUsed };
}

/**
 * Разбирает все служебные директивы ответа (`<!-- iva:silent -->`, `<!-- iva:none -->`,
 * `<memory-used>`, `<telegram-reaction>`) и гарантирует, что сырые теги не доедут до Telegram.
 */
export function parseTelegramDirectives(
  message: string,
  options: { requireChatReply?: boolean } = {},
): TelegramDirectives {
  const { text: afterMemory, memoryUsed } = extractMemoryUsed(message);
  const { text: afterDelivery, silent } = parseTelegramDelivery(
    afterMemory,
    options,
  );
  const { text, reaction } = extractReactionTag(afterDelivery);
  return { text, silent, reaction, memoryUsed };
}

// A 4xx refusal is definitive, except a timeout. A 5xx or an unexpected response
// may come from an intermediary after Telegram took the write.
export function telegramSendStatusUnknown(status: number): boolean {
  return status < 400 || status >= 500 || status === 408;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || !error || !("code" in error)) return;
  const { code } = error;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : undefined;
}

export function telegramSendNetworkCode(error: unknown): string | undefined {
  return errorCode(error instanceof Error ? error.cause : undefined) ?? errorCode(error);
}

export function telegramSendDidNotConnect(code: string | undefined): boolean {
  // Only evidence of failure before a connection is safe. ECONNRESET, generic
  // timeouts/aborts and UND_ERR_SOCKET may all arrive after sending the body.
  return code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN" ||
    code === "UND_ERR_CONNECT_TIMEOUT";
}

/** Extract the delivery choice from a model reply before it reaches the Outbox. */
export function parseTelegramDelivery(
  message: string,
  { requireChatReply = false } = {},
): { text: string; silent: boolean } {
  const choice = turnMarker(message);
  if (!choice) return { text: message, silent: false };
  if (choice.marker === SILENT_MARKER)
    return { text: choice.body, silent: true };
  // In an ordinary chat a leading none cannot cancel the reply (ADR-0030).
  // Never forward a prefixed journal entry, even in that chat.
  const text =
    requireChatReply && choice.index === 0 && !choice.body.includes(SILENT_MARKER)
      ? choice.body
      : "";
  return { text, silent: false };
}

/** Explicit silence in a colleague chat or a Reminder turn. */
export function parseTelegramQuiet(message: string): {
  readonly quiet: boolean;
  readonly note: string;
} {
  const choice = turnMarker(message);
  return choice?.marker === NONE_MARKER
    ? { quiet: true, note: choice.body.trim() }
    : { quiet: false, note: "" };
}
