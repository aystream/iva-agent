// The runtime checks THINKING_EFFORT against this vocabulary. Telegram offers
// a model's live subset, with a conservative fallback when capability data is
// missing. Codex advertises `ultra` and `persistent` as UI modes.
// Its Responses endpoint rejects both strings as reasoning.effort values.
export const CANONICAL_REASONING_EFFORTS = Object.freeze([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

// Subset accepted by eve's authored-definition normalizer (`normalizeAgentReasoningDefinition`)
// for OpenAI-compatible chat/completions endpoints. Canonical `"max"` is absent from eve and
// requires a provider-side wire override (OpenCode Go).
export const COMPATIBLE_REASONING_EFFORTS = Object.freeze([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const);

export type CompatibleReasoningEffort =
  (typeof COMPATIBLE_REASONING_EFFORTS)[number];

export const FALLBACK_REASONING_EFFORTS = Object.freeze([
  "low",
  "medium",
  "high",
]);
