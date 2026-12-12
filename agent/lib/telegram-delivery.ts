const SILENT_MARKER = /^<!-- iva:silent -->(?:\r?\n|$)/u;
const MEMORY_USED_TAG = /<memory-used>([\s\S]*?)<\/memory-used>/giu;
const MEMORY_USED_UNCLOSED = /<memory-used>[\s\S]*$/iu;
const REACTION_EXACT =
  /^<telegram-reaction>\s*([^<\s]{1,16})\s*<\/telegram-reaction>$/iu;
const REACTION_ANY = /<telegram-reaction>([\s\S]*?)<\/telegram-reaction>/giu;
const REACTION_UNCLOSED = /<telegram-reaction>[^\n]*$/iu;

const MAX_MEMORY_USED_REFS = 10;
const MAX_MEMORY_USED_REF_LEN = 200;

/** Стандартный набор эмодзи-реакций, которые принимает Telegram Bot API `setMessageReaction`. */
export const TELEGRAM_REACTION_EMOJI: ReadonlySet<string> = new Set([
  "👍",
  "👎",
  "❤️",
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
  "❤️‍🔥",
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
  "✍️",
  "🤗",
  "🫡",
  "🎅",
  "🎄",
  "☃️",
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
  "🤷‍♂️",
  "🤷",
  "🤷‍♀️",
  "😡",
]);

function normalizeReactionEmoji(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (TELEGRAM_REACTION_EMOJI.has(trimmed)) return trimmed;
  // Модель часто пишет ❤ (U+2764 без variation selector) или 🕊️/☃️ с/без FE0F.
  const withVs16 = `${trimmed}\uFE0F`;
  if (TELEGRAM_REACTION_EMOJI.has(withVs16)) return withVs16;
  const withoutVs16 = trimmed.replaceAll("\uFE0F", "");
  if (TELEGRAM_REACTION_EMOJI.has(withoutVs16)) return withoutVs16;
  return null;
}

/**
 * Вырезает служебный тег `<memory-used>…</memory-used>` (включая оборванный в конце)
 * и возвращает список упомянутых путей карточек. `memoryUsed === null` означает, что
 * тег вообще не встречался; `[]` — модель явно вернула пустой `<memory-used></memory-used>`.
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

/**
 * Разбирает все служебные директивы ответа (`<!-- iva:silent -->`, `<memory-used>`,
 * `<telegram-reaction>`) и гарантирует, что сырые теги не доедут до Telegram и daily-лога.
 */
export function parseTelegramDirectives(message: string): TelegramDirectives {
  const { text: afterSilent, silent } = parseTelegramDelivery(message);
  const { text: afterMemory, memoryUsed } = extractMemoryUsed(afterSilent);
  const trimmed = afterMemory.trim();

  const exact = REACTION_EXACT.exec(trimmed);
  if (exact) {
    const valid = normalizeReactionEmoji(exact[1]);
    if (valid) {
      return { text: "", silent, reaction: valid, memoryUsed };
    }
    // Неизвестный эмодзи в одиночной директиве — отдаём самим символом текстом, чтобы не терять ответ.
    return { text: exact[1].trim(), silent, reaction: null, memoryUsed };
  }

  if (!/<telegram-reaction>/iu.test(afterMemory)) {
    return { text: afterMemory, silent, reaction: null, memoryUsed };
  }

  // Если модель смешала текст и `<telegram-reaction>`, вырезаем тег и отправляем текст.
  let fallbackEmoji = "";
  let stripped = afterMemory.replace(REACTION_ANY, (_m, body: string) => {
    if (!fallbackEmoji) fallbackEmoji = body.trim();
    return "";
  });
  stripped = stripped.replace(REACTION_UNCLOSED, "").trim();
  if (!stripped && fallbackEmoji) {
    const valid = normalizeReactionEmoji(fallbackEmoji);
    if (valid) return { text: "", silent, reaction: valid, memoryUsed };
    return { text: fallbackEmoji, silent, reaction: null, memoryUsed };
  }
  return { text: stripped, silent, reaction: null, memoryUsed };
}

/** Extract the delivery choice from a model reply before it reaches the Outbox. */
export function parseTelegramDelivery(message: string): {
  text: string;
  silent: boolean;
} {
  const marker = SILENT_MARKER.exec(message)?.[0];
  return marker
    ? { text: message.slice(marker.length), silent: true }
    : { text: message, silent: false };
}
