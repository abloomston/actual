/**
 * Keeping the embeddings path inside the provider's call rate limit.
 *
 * An embedding request is tiny and there are a lot of them. The categorization
 * stack embeds a transaction to retrieve its neighbours and embeds the same text
 * again once the transaction is indexed (`embedding.ts` — the serialized form
 * drops `category`, so both calls ask for the same vector), and an ingest runs
 * several transactions at a time. When the provider behind the model answers
 * `429 TooManyRequests` — the Azure tier serving `text-embedding-3-small` limits
 * calls per minute, not tokens — every one of those requests used to fail on its
 * own, in the same second, and the budget saw a wall of errors it could have
 * waited out.
 *
 * Three things happen here, in the one place every upstream embedding call
 * passes through:
 *
 * - **Ask once.** Concurrent identical requests share a single upstream call, and
 *   a request for text embedded moments ago reuses that vector, so the second
 *   embed of a transaction costs nothing.
 * - **Pace.** Only `maxConcurrent` calls are in flight, and their starts stay at
 *   least `minIntervalMs` apart, so an index run arrives upstream as a stream
 *   rather than a burst.
 * - **Back off, together.** A rate-limit rejection is retried — with the
 *   provider's own `Retry-After` when it sent one, otherwise with exponential
 *   backoff and jitter — and the resulting wait becomes a cooldown the whole
 *   process honors, so the calls queued behind a rejected one do not each
 *   discover the same limit for themselves.
 *
 * All of it is bounded: a request waits at most `budgetMs` for a slot and a
 * retry, and refuses more than `maxQueue` callers. Past either bound the endpoint
 * answers `429` with a `Retry-After` of its own instead of holding a browser's
 * categorization open indefinitely. The point is to stop the repeated failed
 * calls, not to hide them.
 */

/** Rejections worth backing off from: the provider said "not yet". */
const RATE_LIMIT_TEXT =
  /(too[\s_-]*many[\s_-]*requests|rate[\s_-]*limit|throttl|exceeded the call)/i;

/**
 * How long a request may be held open to serve an embedding at all. It is spent
 * before the call is made, so a browser waiting on an ingest never waits longer
 * than this for one transaction.
 */
const WAIT_BUDGET_MS = 20_000;
/** Calls in flight at once. The limit is a call rate, so the pace matters more. */
const MAX_CONCURRENT_CALLS = 2;
/**
 * Smallest gap between the start of two upstream calls.
 *
 * The tier behind this model limits calls per minute, and the number is the
 * operator's, not ours: a pace is a floor on burst smoothing, not a claim to
 * know the limit. What adapts is the backoff below and the cooldown every caller
 * shares once one of them is told to wait.
 */
const MIN_CALL_INTERVAL_MS = 400;
/** One call plus two retries: enough to ride out a burst, not enough to hang. */
const MAX_ATTEMPTS = 3;
const BASE_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 8_000;
/** A provider that asks for longer than this is not waited out inside a request. */
const MAX_RETRY_AFTER_MS = 15_000;
/** Callers allowed to queue for a slot before the newest is turned away. */
const MAX_QUEUED_CALLS = 64;
/** How long a finished upstream result is reused for an identical request. */
const RESULT_TTL_MS = 60_000;
/** Results held. Vectors are wide, so this is a memory bound, not a hit-rate one. */
const MAX_CACHED_RESULTS = 128;

/** What a rate-limit rejection said, as far as it said anything. */
export type RateLimitSignal = {
  /** The provider's own ask, in milliseconds; `null` when it sent none. */
  retryAfterMs: number | null;
};

/** A call this process refuses to make, because making it cannot help. */
export class RateLimitedError extends Error {
  /** The answer this failure deserves: the same one the provider would have given. */
  readonly status = 429;
  /** How long the caller should wait before asking again. */
  readonly retryAfterMs: number;
  readonly reason: 'queue-full' | 'past-deadline';

  constructor(reason: 'queue-full' | 'past-deadline', retryAfterMs: number) {
    super(
      reason === 'queue-full'
        ? `Upstream categorization calls are saturated: ${String(
            retryAfterMs,
          )}ms until a slot frees up`
        : `Upstream categorization calls are rate limited: ${String(
            retryAfterMs,
          )}ms until the next slot`,
    );
    this.name = 'RateLimitedError';
    this.reason = reason;
    this.retryAfterMs = Math.max(1, Math.round(retryAfterMs));
  }
}

/** Why a call is about to be tried again, for the log that has to explain it. */
export type RetryInfo = {
  attempt: number;
  maxAttempts: number;
  waitMs: number;
  /** Whether the wait came from `Retry-After` rather than from the backoff. */
  followedRetryAfter: boolean;
};

type HeadersLike =
  | { get: (name: string) => string | null }
  | Record<string, unknown>
  | undefined;

type MaybeHttpError = {
  statusCode?: unknown;
  status?: unknown;
  name?: unknown;
  message?: unknown;
  headers?: HeadersLike;
  rawResponse?: { headers?: HeadersLike; status?: unknown };
  response?: { headers?: HeadersLike; status?: unknown };
};

function headersOf(error: MaybeHttpError): HeadersLike {
  return error.headers ?? error.rawResponse?.headers ?? error.response?.headers;
}

function headerValue(headers: HeadersLike, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') {
    return undefined;
  }
  const bag = headers as { get?: (name: string) => string | null };
  if (typeof bag.get === 'function') {
    return bag.get(name) ?? undefined;
  }
  const record = headers as Record<string, unknown>;
  const key = Object.keys(record).find(
    candidate => candidate.toLowerCase() === name,
  );
  const value = key === undefined ? undefined : record[key];
  if (typeof value === 'number') {
    return String(value);
  }
  return typeof value === 'string' ? value : undefined;
}

function seconds(value: string): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * `Retry-After`, in milliseconds and relative to `now`.
 *
 * Both spellings are honored, and both headers: `retry-after-ms` is what the
 * OpenAI-compatible endpoints send for sub-second asks and wins when present,
 * while `retry-after` is either a number of seconds or an HTTP date.
 */
function retryAfterMsOf(error: unknown, now = Date.now()): number | null {
  const headers = headersOf((error ?? {}) as MaybeHttpError);

  const milliseconds = headerValue(headers, 'retry-after-ms');
  if (milliseconds !== undefined) {
    const value = seconds(milliseconds);
    if (value !== null) {
      return Math.round(value);
    }
  }

  const after = headerValue(headers, 'retry-after');
  if (after === undefined || after.trim() === '') {
    return null;
  }
  const value = seconds(after);
  if (value !== null) {
    return Math.round(value * 1000);
  }
  const date = Date.parse(after);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/**
 * Whether a failure is the provider saying "not yet" rather than "no".
 *
 * The status code is the answer when the SDK's error reached us intact — it
 * types a 429 as `TooManyRequestsResponseError` and carries `statusCode`. A
 * failure that has already been wrapped into a plain `Error` keeps the provider's
 * words, which is what the deployed log line looks like, so the text is the
 * fallback rather than the rule.
 */
function rateLimitOf(error: unknown, now = Date.now()): RateLimitSignal | null {
  if (error === null || typeof error !== 'object') {
    return null;
  }
  const candidate = error as MaybeHttpError;
  const status = [
    candidate.statusCode,
    candidate.status,
    candidate.rawResponse?.status,
    candidate.response?.status,
  ].find(value => typeof value === 'number' && Number.isFinite(value));
  const described = `${String(candidate.name ?? '')} ${String(
    candidate.message ?? '',
  )}`;

  if (status !== 429 && !RATE_LIMIT_TEXT.test(described)) {
    return null;
  }
  return { retryAfterMs: retryAfterMsOf(error, now) };
}

export type RateLimiterOptions = {
  /** Callers allowed to wait for a slot before the newest is refused. */
  maxQueue?: number;
  /** Longest a single request may wait for slots and retries together. */
  budgetMs?: number;
  /** Upstream calls in flight at once. */
  maxConcurrent?: number;
  /** Smallest gap between the start of two upstream calls. */
  minIntervalMs?: number;
  /** Attempts per request, including the first one. */
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** An ask longer than this is passed to the caller instead of waited out. */
  maxRetryAfterMs?: number;
  /** How long a result may be reused for an identical request; 0 disables it. */
  resultTtlMs?: number;
  maxResults?: number;
  onRetry?: (info: RetryInfo) => void;
  /** Injectable clock, so a test can watch a schedule instead of waiting for one. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
};

export type RateLimiter = {
  /**
   * Run `task` for the request `key` describes, once.
   *
   * Identical keys share the same upstream call, whether the other caller is
   * still waiting for its slot or finished a moment ago.
   */
  run<T>(key: string, task: () => Promise<T>): Promise<T>;
  /** Callers waiting for a slot right now. */
  queued(): number;
  /** When the process will start its next upstream call, as an epoch. */
  cooldownUntil(): number;
};

/**
 * A task's failure, thrown as the Error it nearly always is.
 *
 * Identity is what matters here: the caller answers with what the provider said,
 * so a rejection that reached us intact has to leave exactly as it arrived.
 */
function asError(failure: unknown): Error {
  return failure instanceof Error ? failure : new Error(String(failure));
}

type CachedResult = { value: Promise<unknown>; storedAt: number };

/**
 * A limiter over the calls one process makes to one upstream.
 *
 * The state is deliberately shared rather than per request: a rate limit belongs
 * to the provider and to every budget synced to this server at once, so the
 * cooldown a rejected call learned has to be the cooldown all the others see.
 */
function createRateLimiter(options: RateLimiterOptions = {}): RateLimiter {
  const maxQueue = options.maxQueue ?? MAX_QUEUED_CALLS;
  const budgetMs = options.budgetMs ?? WAIT_BUDGET_MS;
  const maxConcurrent = options.maxConcurrent ?? MAX_CONCURRENT_CALLS;
  const minIntervalMs = options.minIntervalMs ?? MIN_CALL_INTERVAL_MS;
  const maxAttempts = Math.max(1, options.maxAttempts ?? MAX_ATTEMPTS);
  const baseDelayMs = options.baseDelayMs ?? BASE_RETRY_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? MAX_RETRY_DELAY_MS;
  const maxRetryAfterMs = options.maxRetryAfterMs ?? MAX_RETRY_AFTER_MS;
  const resultTtlMs = options.resultTtlMs ?? RESULT_TTL_MS;
  const maxResults = Math.max(0, options.maxResults ?? MAX_CACHED_RESULTS);
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>(resolve => {
        setTimeout(resolve, ms);
      }));
  const onRetry = options.onRetry;

  /** In-flight calls, by request identity, so identical work joins one call. */
  const pending = new Map<string, Promise<unknown>>();
  /** Finished calls, newest last, so a run that embeds twice costs one. */
  const results = new Map<string, CachedResult>();

  let inFlight = 0;
  let queued = 0;
  /** The earliest start not yet handed out, as an epoch. */
  let nextSlotAt = 0;
  /** Until when the provider has asked this process not to call. */
  let cooldownUntil = 0;
  const slots: Array<() => void> = [];

  function remember(key: string, value: Promise<unknown>): void {
    if (resultTtlMs <= 0 || maxResults === 0) {
      return;
    }
    results.delete(key);
    results.set(key, { value, storedAt: now() });
    while (results.size > maxResults) {
      const oldest = results.keys().next();
      if (oldest.done === true) {
        break;
      }
      results.delete(oldest.value);
    }
  }

  function reusable(key: string): Promise<unknown> | undefined {
    const hit = results.get(key);
    if (!hit) {
      return undefined;
    }
    if (now() - hit.storedAt >= resultTtlMs) {
      results.delete(key);
      return undefined;
    }
    return hit.value;
  }

  /** Take a slot, waiting out the pace and the shared cooldown to get it. */
  async function acquire(deadline: number): Promise<void> {
    while (inFlight >= maxConcurrent) {
      if (queued >= maxQueue) {
        throw new RateLimitedError(
          'queue-full',
          // At least one interval: these waiters are turned away because the
          // queue is deep, and the next slot is no sooner than the pace allows.
          Math.max(minIntervalMs, Math.max(nextSlotAt, cooldownUntil) - now()),
        );
      }
      queued += 1;
      try {
        await new Promise<void>(resolve => {
          slots.push(resolve);
        });
      } finally {
        queued -= 1;
      }
    }
    inFlight += 1;

    // The slot is claimed before waiting, so two callers released at the same
    // instant never start together and the interval is measured between starts.
    const slot = Math.max(now(), cooldownUntil, nextSlotAt);
    nextSlotAt = slot + minIntervalMs;
    const remaining = deadline - now();
    if (slot - now() > remaining) {
      release();
      throw new RateLimitedError('past-deadline', slot - now());
    }
    if (slot > now()) {
      await sleep(slot - now());
    }
  }

  function release(): void {
    inFlight -= 1;
    slots.shift()?.();
  }

  /** Exponential, and never a fixed schedule: a shared limit recovers faster
   * when the retries of different budgets do not land in the same second. */
  function backoffMs(attempt: number): number {
    const window = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
    return Math.round(window / 2 + random() * (window / 2));
  }

  async function execute<T>(
    task: () => Promise<T>,
    deadline: number,
  ): Promise<T> {
    let attempt = 0;

    while (true) {
      attempt += 1;
      await acquire(deadline);

      let failure: unknown;
      try {
        const value = await task();
        release();
        return value;
      } catch (error) {
        release();
        failure = error;
      }

      const signal = rateLimitOf(failure, now());
      if (!signal) {
        // Anything else is a real answer, and repeating it faster helps nobody.
        throw asError(failure);
      }

      const askedMs = signal.retryAfterMs ?? backoffMs(attempt);
      // A provider's ask is a fact about its limit, but it is not allowed to
      // stall every budget on this server: past the ceiling the ask belongs to
      // the caller, which hears it as a 429 with `Retry-After`.
      const waitMs = Math.min(askedMs, maxRetryAfterMs);
      const isLastAttempt = attempt >= maxAttempts;
      const asksTooMuch = askedMs > maxRetryAfterMs;
      // The wait is spent as a cooldown rather than as this call's own sleep: the
      // next iteration's slot lands there, and every other caller waits with it.
      cooldownUntil = Math.max(cooldownUntil, now() + waitMs);

      if (isLastAttempt || asksTooMuch || now() + askedMs > deadline) {
        throw asError(failure);
      }
      onRetry?.({
        attempt,
        maxAttempts,
        waitMs,
        followedRetryAfter: signal.retryAfterMs !== null,
      });
    }
  }

  async function run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const cached = reusable(key);
    if (cached) {
      return cached as Promise<T>;
    }
    const inFlightCall = pending.get(key);
    if (inFlightCall) {
      return inFlightCall as Promise<T>;
    }

    const call = execute(task, now() + budgetMs);
    pending.set(key, call);
    try {
      const value = await call;
      remember(key, Promise.resolve(value));
      return value;
    } finally {
      if (pending.get(key) === call) {
        pending.delete(key);
      }
    }
  }

  return {
    run,
    queued: () => queued,
    cooldownUntil: () => cooldownUntil,
  };
}

export { createRateLimiter, rateLimitOf, retryAfterMsOf };
