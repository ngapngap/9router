// OpenAI-compatible error types mapping (client-facing)
export const ERROR_TYPES = {
  400: { type: "invalid_request_error", code: "bad_request" },
  401: { type: "authentication_error", code: "invalid_api_key" },
  402: { type: "billing_error", code: "payment_required" },
  403: { type: "permission_error", code: "insufficient_quota" },
  404: { type: "invalid_request_error", code: "model_not_found" },
  406: { type: "invalid_request_error", code: "model_not_supported" },
  429: { type: "rate_limit_error", code: "rate_limit_exceeded" },
  500: { type: "server_error", code: "internal_server_error" },
  502: { type: "server_error", code: "bad_gateway" },
  503: { type: "server_error", code: "service_unavailable" },
  504: { type: "server_error", code: "gateway_timeout" }
};

// Default error messages per status code (client-facing)
export const DEFAULT_ERROR_MESSAGES = {
  400: "Bad request",
  401: "Invalid API key provided",
  402: "Payment required",
  403: "You exceeded your current quota",
  404: "Model not found",
  406: "Model not supported",
  429: "Rate limit exceeded",
  500: "Internal server error",
  502: "Bad gateway - upstream provider error",
  503: "Service temporarily unavailable",
  504: "Gateway timeout"
};

// Exponential backoff config for rate limits
export const BACKOFF_CONFIG = {
  base: 2000,
  max: 5 * 60 * 1000,
  maxLevel: 15
};

// Default cooldown for transient/unknown errors
export const TRANSIENT_COOLDOWN_MS = 30 * 1000;

// An empty AutoClaw wallet ("Insufficient points") is not a rate limit: it stays empty
// until points are granted again, and the wallet endpoint reports no reset time. Lock the
// ACCOUNT (not the model) for an hour, then re-probe the wallet every 30 minutes; the probe
// clears the lock as soon as points are back, and extends it by another 30 minutes while
// they are not.
export const POINTS_EXHAUSTED_COOLDOWN_MS = 60 * 60 * 1000;
export const POINTS_RECHECK_MS = 30 * 60 * 1000;

// Hard cap for provider-reported rate limit cooldown (e.g. codex resets_at can be 5-6h)
export const MAX_RATE_LIMIT_COOLDOWN_MS = 30 * 60 * 1000;

// Cooldown durations (ms)
const COOLDOWN = {
  long: 2 * 60 * 1000,
  short: 5 * 1000,
};

/**
 * Unified error classification rules.
 * Checked top-to-bottom: text rules first (by order), then status rules.
 * Each rule: { text?, status?, cooldownMs?, backoff? }
 *   - text: substring match (case-insensitive) on error message
 *   - status: HTTP status code match
 *   - cooldownMs: fixed cooldown duration
 *   - backoff: true = use exponential backoff (rate limit)
 */
export const ERROR_RULES = [
  // --- Text-based rules (checked first, order = priority) ---
  { provider: "codex", text: "model is not supported when using codex with a chatgpt account", cooldownMs: MAX_RATE_LIMIT_COOLDOWN_MS },
  // WorkBuddy AI's international gateway blocks the account/IP, so let its connection back off.
  { provider: "workbuddy-ai", text: "request illegal", backoff: true },
  { provider: "workbuddy-ai", text: "conversation id missing", backoff: true },
  { text: "no credentials",           cooldownMs: COOLDOWN.long },
  // AutoClaw's wallet is empty ("429 Insufficient points"). Account-wide: every model on
  // this connection spends the same wallet, so locking one model leaves the others to hit
  // the same wall. Locked for an hour and re-probed every 30 minutes by the points
  // re-check job, which clears the lock once points are granted again.
  { text: "insufficient points",      cooldownMs: POINTS_EXHAUSTED_COOLDOWN_MS, accountWide: true, pointsExhausted: true },
  // AutoClaw's per-model free quota ("GLM-5.4 free quota used up. Subscribe to a
  // membership") is not a rate limit either: it resets once a day, not in seconds.
  // The default 429 backoff starts at 2s and never climbs — a success on another
  // model of the same connection resets backoffLevel to 0, so every glm-5.4
  // request walked the whole pool at 2s per account (1,240 429s/day measured).
  // Lock the MODEL (not the account) for an hour; the account keeps serving
  // other models, and one probe per hour per account replaces the thrash.
  { text: "free quota used up",       cooldownMs: 60 * 60 * 1000 },
  { text: "request not allowed",      cooldownMs: COOLDOWN.short },
  { text: "improperly formed request", cooldownMs: COOLDOWN.long },
  { text: "rate limit",               backoff: true },
  { text: "too many requests",        backoff: true },
  { text: "quota exceeded",           backoff: true },
  { text: "insufficient credit",      backoff: true },
  { text: "credit balance is too low", backoff: true },
  { text: "capacity",                 backoff: true },
  { text: "overloaded",               backoff: true },
  // AutoClaw answers a history it cannot read (an agentic transcript far past what its
  // gateway parses) with HTTP 500 `{"message":"parse response failed"}` after ~25s. The
  // fault is in the REQUEST, not the credential: every account in the pool returns the
  // same 500 for the same body, so cooling accounts down one by one only walks the whole
  // pool into `unavailable` and leaves unrelated requests with no account at all. Mark it
  // request-scoped so the member advances without a cooldown.
  { text: "parse response failed", requestScoped: true },

  // --- Status-based rules (fallback when text doesn't match) ---
  { status: 401, cooldownMs: COOLDOWN.long },
  { status: 402, cooldownMs: COOLDOWN.long },
  { status: 403, cooldownMs: COOLDOWN.long },
  { status: 404, cooldownMs: COOLDOWN.long },
  { status: 429, backoff: true },
];

// Backward compat: COOLDOWN_MS object (used by index.js re-export)
export const COOLDOWN_MS = {
  unauthorized: COOLDOWN.long,
  paymentRequired: COOLDOWN.long,
  notFound: COOLDOWN.long,
  transient: TRANSIENT_COOLDOWN_MS,
  requestNotAllowed: COOLDOWN.short,
};
