/**
 * Failure taxonomy for AI mapping runs.
 *
 * Two classes of failure exist and they must never be conflated:
 *
 * - `AiUnavailableError` — the *account or service* is unavailable (rate
 *   limit, exhausted account cap, bad credentials, capacity, network).
 *   These are transient: the mapper backs off and retries later, and nothing
 *   is cached — the device keeps its static mapping until the account works
 *   again.
 * - A plain `Error` / an invalid descriptor — the *run itself* failed. Only
 *   an invalid descriptor candidate is a permanent, cacheable outcome
 *   (`rejected` in `ai_mappings`); everything else is logged and retried on
 *   the next natural trigger.
 */

export type AiFailureKind =
  | 'rate_limited' // API 429 / too many requests
  | 'usage_limit' // an account-level usage or spend cap is exhausted
  | 'auth_failed' // invalid or revoked API key
  | 'billing' // out of credit / payment required
  | 'overloaded' // API 529 / capacity
  | 'network' // transport or unclassified execution failure
  | 'aborted'; // the hub's own watchdog cancelled the run

export class AiUnavailableError extends Error {
  readonly kind: AiFailureKind;
  /** When the account is expected to work again, if the provider said so. */
  readonly resetAt: Date | undefined;

  constructor(kind: AiFailureKind, message: string, resetAt?: Date) {
    super(message);
    this.name = 'AiUnavailableError';
    this.kind = kind;
    this.resetAt = resetAt;
  }
}

// Order matters: usage-cap wording ("usage limit", "spend limit") also
// contains "limit", so it must be tested before the generic rate-limit
// patterns. Text matching is now the *fallback* — `classifyApiError` below
// reads the HTTP status the Messages API actually returned, and only falls
// through to here for the cases a status code cannot separate (a 400 that is
// really an exhausted credit balance) or for errors that never reached HTTP.
//
// **`limit reached` is the loosest alternative here, so it yields to anything
// more specific.** OpenAI's ordinary per-minute 429 says "Rate limit reached
// for <model> in organization …", which that alternative would otherwise claim
// as an exhausted account cap — and the two are answered very differently: a
// rate limit is a short retry, a cap waits for the provider's own reset and
// tells the owner their month is spent. Most-specific-first, the same rule
// `diagnosis.ts` and the Zigbee write failures follow.
const USAGE_CAP = /usage limit|spend limit|monthly limit|weekly limit|quota exceeded/i;
const LIMIT_REACHED = /limit reached/i;
const SAYS_RATE_LIMIT = /rate.?limit/i;
const RATE_LIMIT = /rate.?limit|\b429\b|too many requests|number of request/i;
const AUTH = /\b401\b|\b403\b|authentication|unauthorized|forbidden|invalid (?:api.?key|bearer|token)|api.?key.*invalid|token.*(?:expired|revoked)|expired.*token/i;
// OpenAI says an account has run dry in three ways, none of them a 402: the
// prepaid wording ("You have no credits remaining. Add credits to continue…"),
// the older one ("You exceeded your current quota, please check your plan and
// billing details"), and the code both carry (`insufficient_quota`). Each
// arrives as a 429 or inside a stream that had already answered 200, so the
// status says "slow down" about an account that will not answer at all.
const BILLING =
  /\b402\b|billing|credit balance|insufficient credit|payment required|purchase credits|no credits? remaining|add credits|insufficient[_ ]quota|exceeded your current quota/i;
const OVERLOADED = /\b529\b|overloaded|capacity constraints/i;
const NETWORK = /\benotfound\b|\beconnrefused\b|\betimedout\b|\beconnreset\b|fetch failed|network error|socket hang up|connection error/i;

/**
 * An exhausted account cap rather than a speed bump — see the note above the
 * patterns for why `limit reached` alone is not enough to say so.
 */
function isUsageCap(text: string): boolean {
  if (USAGE_CAP.test(text)) return true;
  return LIMIT_REACHED.test(text) && !SAYS_RATE_LIMIT.test(text);
}

/**
 * An account with nothing left to spend, rather than a speed bump.
 *
 * **Ahead of the rate-limit patterns, and only where the text does not say
 * "rate limit" itself.** OpenAI's out-of-credit refusal is a 429 and its code
 * is `insufficient_quota`, so read loosely it is a rate limit — and the two
 * are answered very differently: a rate limit is "try again in a minute",
 * which on an empty account is a button that can only fail again. The guard
 * is for the opposite mistake: a free-tier rate limit names the billing page
 * ("add a payment method … at platform.openai.com/account/billing"), and that
 * one really is a speed bump.
 */
function isOutOfCredit(text: string): boolean {
  return BILLING.test(text) && !SAYS_RATE_LIMIT.test(text);
}

/**
 * Classify an error/result text from an agent run into a transient
 * availability failure, or `null` when the text does not look like an
 * account/service problem (i.e. the run failed on its own merits).
 */
export function classifyAgentFailure(text: string): AiUnavailableError | null {
  if (isUsageCap(text)) {
    return new AiUnavailableError('usage_limit', text, parseResetHint(text));
  }
  if (isOutOfCredit(text)) return new AiUnavailableError('billing', text);
  if (RATE_LIMIT.test(text)) {
    return new AiUnavailableError('rate_limited', text, parseResetHint(text));
  }
  if (AUTH.test(text)) return new AiUnavailableError('auth_failed', text);
  if (BILLING.test(text)) return new AiUnavailableError('billing', text);
  if (OVERLOADED.test(text)) return new AiUnavailableError('overloaded', text);
  if (NETWORK.test(text)) return new AiUnavailableError('network', text);
  return null;
}

/**
 * The parts of an Anthropic SDK error this module reads. Matched structurally
 * rather than with `instanceof` so the taxonomy stays testable with plain
 * objects and this file never has to import the SDK.
 */
interface ApiErrorLike {
  status?: unknown;
  headers?: unknown;
  message?: unknown;
  /**
   * The vendor's own code for the refusal, where its body carried one
   * (`insufficient_quota`) — read beside the message, since a refusal can
   * carry the code that says what happened under a sentence that does not.
   * `errorCodeIn` digs it out of a body.
   */
  code?: unknown;
}

/**
 * The vendor's code for a refusal, from its response body as text or already
 * parsed: OpenAI's `{error: {code}}`. Undefined for a body that carries none,
 * which is every Anthropic refusal — its body names a `type`, and its message
 * is what says a balance has run out.
 *
 * **Passed to `classifyApiError` beside the message, never into it.** A 429
 * whose body is `{error: {code: 'insufficient_quota'}}` and a sentence that
 * says nothing of credit — or no sentence at all — was read as a rate limit,
 * because every caller handed the classifier the message alone; and a rate
 * limit is a "try again in a minute" that can only fail again on an empty
 * account.
 */
export function errorCodeIn(body: unknown): string | undefined {
  let parsed: unknown = body;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body);
    } catch {
      return undefined;
    }
  }
  const code = (parsed as { error?: { code?: unknown } } | null | undefined)?.error?.code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
}

/**
 * Classify a thrown Messages API error.
 *
 * The HTTP status is the primary signal and is far more reliable than the
 * text matching below it — that was only ever a workaround for the Agent
 * SDK, which relayed API failures as subprocess output with the status code
 * lost somewhere in the middle. Two statuses still need the text: a 400 can
 * be an exhausted credit balance (Anthropic reports that as an
 * `invalid_request_error`, not a 402), and an error that never reached HTTP
 * has no status at all.
 *
 * Returns `null` when the failure is not an account/service problem — a
 * malformed request is the hub's own bug, and arming a backoff gate over it
 * would hide it behind a retry timer.
 */
export function classifyApiError(error: unknown, now: Date = new Date()): AiUnavailableError | null {
  if (error === null || typeof error !== 'object') {
    return typeof error === 'string' ? classifyAgentFailure(error) : null;
  }
  const candidate = error as ApiErrorLike;
  const message = typeof candidate.message === 'string' ? candidate.message : String(error);
  const status = typeof candidate.status === 'number' ? candidate.status : undefined;
  const retryAfter = readRetryAfter(candidate.headers, now);
  // What the patterns read: the vendor's code beside its sentence, so a
  // refusal whose code says what happened is read by it even when the
  // sentence does not. The error carries the sentence alone.
  const code = typeof candidate.code === 'string' && candidate.code.length > 0 ? candidate.code : undefined;
  const said = code !== undefined ? `${code}: ${message}` : message;

  if (status === 429) {
    // A 429 is a rate limit unless the body says an account cap is exhausted
    // — those want the provider's own reset time, not a short retry — or that
    // the account is out of credit, which OpenAI also answers with a 429 and
    // which no amount of waiting fixes, so it gets no reset time at all.
    if (isUsageCap(said)) {
      return new AiUnavailableError('usage_limit', message, retryAfter ?? parseResetHint(message, now));
    }
    if (isOutOfCredit(said)) return new AiUnavailableError('billing', message);
    return new AiUnavailableError('rate_limited', message, retryAfter ?? parseResetHint(message, now));
  }
  if (status === 401 || status === 403) return new AiUnavailableError('auth_failed', message);
  if (status === 402) return new AiUnavailableError('billing', message);
  if (status === 529) return new AiUnavailableError('overloaded', message, retryAfter);
  if (status !== undefined && status >= 500) return new AiUnavailableError('overloaded', message, retryAfter);
  if (status === 400) {
    // Only a 400 that is really a billing problem is transient. Every other
    // 400 means the hub sent something the API rejected — surface it.
    return BILLING.test(said) ? new AiUnavailableError('billing', message) : null;
  }
  if (status !== undefined) return null;

  // No status: a transport failure, an aborted socket, or something the SDK
  // threw before it ever issued a request.
  return classifyAgentFailure(message) ?? new AiUnavailableError('network', message);
}

/**
 * `retry-after` is the provider telling us exactly when to come back, which
 * beats every heuristic in this file. Seconds or an HTTP date, from either a
 * `Headers` instance or a plain object.
 */
function readRetryAfter(headers: unknown, now: Date): Date | undefined {
  const raw = readHeader(headers, 'retry-after');
  if (raw === undefined) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return new Date(now.getTime() + seconds * 1000);
  }
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function readHeader(headers: unknown, name: string): string | undefined {
  if (headers === null || typeof headers !== 'object') return undefined;
  const getter = (headers as { get?: unknown }).get;
  if (typeof getter === 'function') {
    const value = (getter as (key: string) => unknown).call(headers, name);
    return typeof value === 'string' ? value : undefined;
  }
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === name && typeof value === 'string') return value;
  }
  return undefined;
}

/**
 * Best-effort extraction of a "when does the limit reset" hint from the
 * provider's wording. Known shapes:
 *   "Claude AI usage limit reached|1752710400"          (unix seconds)
 *   "You've hit your session limit · resets 11pm (UTC)" (wall clock, UTC)
 *   "…resets at 07:30 (UTC)"
 */
export function parseResetHint(text: string, now: Date = new Date()): Date | undefined {
  const epoch = /\|(\d{9,13})\b/.exec(text);
  if (epoch) {
    const n = Number(epoch[1]);
    const date = new Date(n > 1e12 ? n : n * 1000);
    return Number.isNaN(date.getTime()) ? undefined : date;
  }
  const clock = /resets(?:\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(text);
  if (clock) {
    const rawHour = Number(clock[1]);
    const minute = clock[2] ? Number(clock[2]) : 0;
    const meridiem = clock[3]?.toLowerCase();
    if (rawHour > 23 || minute > 59) return undefined;
    let hour = rawHour;
    if (meridiem === 'pm' && rawHour < 12) hour = rawHour + 12;
    if (meridiem === 'am' && rawHour === 12) hour = 0;
    // The provider phrases these in UTC; without a zone we still assume UTC —
    // an hour or two of skew only delays a retry, never breaks anything.
    const candidate = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, minute, 0, 0),
    );
    if (candidate.getTime() <= now.getTime()) candidate.setUTCDate(candidate.getUTCDate() + 1);
    return candidate;
  }
  return undefined;
}

/**
 * What to record about a run that failed on its own merits, in words somebody
 * can act on.
 *
 * This is the `diagnosis.ts` rule — *name a failure, don't just relay it* —
 * applied to the run log, and it exists because of what the apps were
 * actually showing. An SDK error's `message` is the HTTP status with the whole
 * response body glued to it, so a device row in GetHome Studio read
 * `400 {"type":"error","error":{"type":"invalid_request_error","message":"…"}}`
 * — three quarters punctuation, and the one sentence that says what to do
 * buried in the middle of it. Worse, the actionable cases are invisible in
 * there: an `anthropic-workspace-id` refusal is a *configuration* problem with
 * a two-minute fix, and it looked exactly like a run that had simply gone
 * wrong.
 *
 * Three rules, the same three the Zigbee diagnosis holds:
 *
 *  - **an unrecognised failure is still reported** — with the provider's own
 *    sentence dug out of its envelope, never with a guess bolted on;
 *  - **patterns are most-specific-first**, because a configuration refusal is
 *    also, read loosely, an invalid request;
 *  - **nothing here throws**: it runs inside the catch of a run that has
 *    already failed, and the shape it is handed is whatever was thrown.
 */
export function describeRunFailure(error: unknown): { kind: string; message: string } {
  const detail = readableFailure(error);
  for (const rule of CONFIG_FAILURES) {
    if (rule.match.test(detail)) return { kind: 'config', message: `${detail} ${rule.fix}` };
  }
  return { kind: 'run_failed', message: detail };
}

/**
 * Provider refusals that are really settings, each with the fix beside it.
 *
 * A key belongs to a person here — it is the home's own, pasted in by whoever
 * owns the hub — so the fix has to be something they can do from the app or
 * the vendor's console, and it must not name a vendor the home may not even
 * be using. Add a row only for a refusal whose remedy is genuinely known;
 * a wrong instruction is worse than the provider's own words.
 */
const CONFIG_FAILURES: readonly { match: RegExp; fix: string }[] = [
  {
    // An identity-linked key (a personal or service-account key created
    // without a workspace) works across several workspaces, so every request
    // has to name the one it acts in. The hub sends no such header, by
    // design — one home, one key, one place to spend it.
    match: /anthropic-workspace-id/i,
    fix:
      'The saved key is not tied to a single workspace, and the hub does not choose one. ' +
      'Create a key scoped to one workspace and save that instead.',
  },
];

/**
 * The sentence inside a provider's error, without the envelope.
 *
 * The Anthropic SDK hands the sentence over by itself as `apiMessage`, and
 * that is read first. From 1.17 its `message` is no longer `<status> <body>`
 * but `<status> <sentence> (request_id: …, path: …, type: …)`, which has no
 * JSON in it to dig out, so a parse alone reported the brackets on every run
 * log, chat note and room-picture failure. `apiMessage` is there on the
 * versions before that too, so this does not depend on which one is installed.
 *
 * Anything else stringified as `<status> <body>` — an older SDK, or a body
 * glued onto a message by hand — has JSON with the useful line at
 * `error.message`. Anything that doesn't parse is returned unchanged — a
 * message that is already prose must survive this untouched, and so must one
 * whose shape nobody here has seen.
 *
 * Separate from `describeRunFailure` because the two are wanted apart: a
 * transient failure keeps the kind the classifier gave it (`rate_limited`,
 * `auth_failed`) and only wants its wording cleaned up.
 */
export function readableFailure(error: unknown): string {
  const apiMessage = (error as { apiMessage?: unknown } | null | undefined)?.apiMessage;
  if (typeof apiMessage === 'string' && apiMessage.length > 0) return apiMessage;
  const text = error instanceof Error ? error.message : String(error);
  const start = text.indexOf('{');
  if (start === -1) return text;
  try {
    const body: unknown = JSON.parse(text.slice(start));
    const inner = (body as { error?: { message?: unknown } } | null)?.error?.message;
    return typeof inner === 'string' && inner.length > 0 ? inner : text;
  } catch {
    return text;
  }
}
