import { createHash } from 'node:crypto';

import { OpenRouter } from '@openrouter/sdk';
import type { ChatResult } from '@openrouter/sdk/models';
import type { CreateEmbeddingsResponseBody } from '@openrouter/sdk/models/operations';

import { createRateLimiter, RateLimitedError, rateLimitOf } from './rate-limit';
import type { RateLimiter, RateLimiterOptions, RetryInfo } from './rate-limit';

/**
 * The OpenRouter calls the categorization stack makes on a browser's behalf.
 *
 * A budget opened in a web tab has no API key, so its requests arrive here and
 * leave again with the key attached — and the key goes no further than this
 * process. It is read straight from `process.env.ACTUAL__OPENROUTER_API_KEY`, the
 * same contract as the desktop server and the Node API client
 * (`packages/loot-core/src/server/categorization/settings.ts`), and is never
 * returned to a client or written to a log: an upstream failure is reduced to a
 * status and a bounded, redacted message.
 *
 * Zero Data Retention is pinned here rather than trusted to the caller, exactly
 * like `openrouter.ts` in loot-core pins it for hosts that run the stack in their
 * own process. A request that asks for anything else is rejected rather than
 * forwarded, because a retaining endpoint would keep the payees, notes and raw
 * synced data sitting in the prompt. See
 * `packages/loot-core/src/server/categorization/OPENROUTER-ZDR.md`.
 */

const OPENROUTER_API_KEY_ENV_VAR = 'ACTUAL__OPENROUTER_API_KEY';

/** Requests are network-bound; a stalled upstream must not hang one forever. */
const REQUEST_TIMEOUT_MS = 120_000;

/**
 * The fields a caller may send. Anything outside this list is dropped instead of
 * forwarded: the relay exists to run the categorization stack's requests, not to
 * be a general OpenRouter proxy.
 */
const CHAT_FIELDS = [
  'messages',
  'model',
  'maxTokens',
  'temperature',
  'responseFormat',
  'promptCacheKey',
  'promptCacheOptions',
  'reasoning',
] as const;

const EMBEDDING_FIELDS = ['model', 'input', 'dimensions'] as const;

/** @returns the configured key, or an empty string when there is none */
function getApiKey(): string {
  const value = process.env[OPENROUTER_API_KEY_ENV_VAR];
  return typeof value === 'string' ? value.trim() : '';
}

/** @returns whether this process can call OpenRouter at all */
function hasApiKey(): boolean {
  return getApiKey().length > 0;
}

// One client per key, so rotating the environment cannot leave an old
// credential reachable in memory.
let client: OpenRouter | undefined;
let clientKey: string | null = null;

function getClient(): OpenRouter | null {
  const apiKey = getApiKey();
  if (!apiKey) {
    return null;
  }
  if (!client || clientKey !== apiKey) {
    client = new OpenRouter({ apiKey, timeoutMs: REQUEST_TIMEOUT_MS });
    clientKey = apiKey;
  }
  return client;
}

/** Drop the cached client; used by tests that change the environment. */
function resetClient(): void {
  client = undefined;
  clientKey = null;
}

class OpenRouterError extends Error {
  readonly status: number;
  /** What the provider asked for, when it rejected us for rate limiting. */
  readonly retryAfterMs: number | null;

  constructor(
    message: string,
    status = 502,
    retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = 'OpenRouterError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * A bounded, credential-free description of a failure.
 *
 * OpenRouter errors can carry request or response details; anything shaped like a
 * key or an authorization header is stripped before the message is logged or sent
 * back to a client.
 */
function redact(value: unknown): string {
  return String(value ?? '')
    .replace(/sk-[A-Za-z0-9_\-.]{6,}/g, '[redacted-secret]')
    .replace(
      /\b(bearer|authorization|x-api-key)(\s*[:=]\s*)\S+/gi,
      '$1$2[redacted-secret]',
    )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

function toOpenRouterError(error: unknown): OpenRouterError {
  if (error instanceof OpenRouterError) {
    return error;
  }
  const candidate = error as { name?: string; statusCode?: unknown } | null;
  if (candidate?.name === 'AbortError') {
    return new OpenRouterError('OpenRouter timed out', 504);
  }
  const status =
    typeof candidate?.statusCode === 'number' ? candidate.statusCode : 502;
  return new OpenRouterError(
    `OpenRouter request failed: ${redact(error)}`,
    status,
    rateLimitOf(error)?.retryAfterMs ?? null,
  );
}

function missingKey(): OpenRouterError {
  return new OpenRouterError(
    `${OPENROUTER_API_KEY_ENV_VAR} is not set on this server`,
    503,
  );
}

/**
 * The SDK types its replies as the parsed result *or* a stream, because one call
 * site asks for either. Streaming is never requested here, so anything else is a
 * failure rather than something to walk blindly.
 */
function isChatResult(result: unknown): result is ChatResult {
  return (
    typeof result === 'object' &&
    result !== null &&
    'choices' in result &&
    Array.isArray((result as { choices: unknown }).choices)
  );
}

function isEmbeddingResult(
  result: unknown,
): result is CreateEmbeddingsResponseBody {
  return (
    typeof result === 'object' &&
    result !== null &&
    'data' in result &&
    Array.isArray((result as { data: unknown }).data)
  );
}

function pick(
  request: Record<string, unknown>,
  fields: readonly string[],
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const field of fields) {
    if (request[field] !== undefined) {
      picked[field] = request[field];
    }
  }
  return picked;
}

/**
 * A chat completion, in the shape loot-core's transports return.
 *
 * @param request the OpenRouter chat request the stack built
 */
async function chatCompletion(request: Record<string, unknown>): Promise<{
  choices: Array<{
    message: { content: string | null; reasoning: string | null };
  }>;
}> {
  const openRouter = getClient();
  if (!openRouter) {
    throw missingKey();
  }

  try {
    const result = await openRouter.chat.send({
      chatRequest: {
        ...pick(request, CHAT_FIELDS),
        // Never let a caller pick a retaining endpoint, and never ask for a
        // stream: the judge parses one complete JSON object.
        provider: { zdr: true },
        stream: false,
      } as never,
    });

    if (!isChatResult(result)) {
      throw new OpenRouterError(
        'OpenRouter returned a streaming response unexpectedly',
        502,
      );
    }

    const choices = Array.isArray(result.choices) ? result.choices : [];
    return {
      choices: choices.map(choice => ({
        message: {
          content:
            typeof choice.message?.content === 'string'
              ? choice.message.content
              : null,
          reasoning:
            typeof choice.message?.reasoning === 'string'
              ? choice.message.reasoning
              : null,
        },
      })),
    };
  } catch (error) {
    throw toOpenRouterError(error);
  }
}

/**
 * The one rate limiter every embedding call passes through.
 *
 * The call rate limit belongs to the provider and to this server's key, not to a
 * connection, so the pace and the cooldown a rejection taught have to be shared
 * by every budget that asks at the same time.
 */
let embeddings: RateLimiter | undefined;

/** The one line a rate-limited call earns, whether it recovers or not. */
function logRetry(info: RetryInfo): void {
  console.log(
    `Categorization embeddings rate limited: retrying attempt ${String(
      info.attempt + 1,
    )} of ${String(info.maxAttempts)} in ${String(Math.round(info.waitMs))}ms${
      info.followedRetryAfter ? ' (provider Retry-After)' : ''
    }`,
  );
}

function embeddingLimiter(): RateLimiter {
  embeddings ??= createRateLimiter({ onRetry: logRetry });
  return embeddings;
}

/**
 * Drop the shared limiter, so a cooldown or a remembered vector never leaks from
 * one test into the next. Options install a limiter of the caller's own: a test
 * that needs a schedule it can watch rather than wait for.
 */
function resetEmbeddingLimiter(options?: RateLimiterOptions): void {
  embeddings = options
    ? createRateLimiter({ onRetry: logRetry, ...options })
    : undefined;
}

/** Only the shapes `validateEmbeddingRequest` admits: two different requests
 * must not fold onto one key, so anything else contributes nothing. */
function partOf(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  return typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : '';
}

/**
 * What an embedding request is, minus everything that cannot change the answer.
 *
 * Two callers asking for the same text from the same model at the same width want
 * the same vector, so they cost one upstream call. Hashed, because the text is a
 * serialized transaction and the key lives in a map: the server keeps no
 * transaction contents in memory, and a digest says nothing about who asked.
 */
function embeddingKeyOf(request: Record<string, unknown>): string {
  const picked = pick(request, EMBEDDING_FIELDS);
  return createHash('sha256')
    .update(
      [
        partOf(picked.model),
        partOf(picked.dimensions),
        partOf(picked.input),
      ].join('\u0000'),
    )
    .digest('hex');
}

/**
 * Embedding vectors, in the shape loot-core's transports return.
 *
 * A browser embeds a transaction to retrieve its neighbours and embeds the same
 * text again to index it, so an index run is a burst of these calls — which is
 * how a per-minute call limit on the provider turns into dozens of failures in
 * one minute. The limiter turns the burst into a paced stream and rides out the
 * rejections it does cause.
 *
 * @param request the OpenRouter embedding request the stack built
 */
async function embed(request: Record<string, unknown>): Promise<{
  data: Array<{ embedding: number[]; index?: number }>;
  model?: string;
}> {
  const openRouter = getClient();
  if (!openRouter) {
    throw missingKey();
  }

  try {
    const result = await embeddingLimiter().run(embeddingKeyOf(request), () =>
      openRouter.embeddings.generate({
        requestBody: {
          ...pick(request, EMBEDDING_FIELDS),
          provider: { zdr: true },
        } as never,
      }),
    );

    if (!isEmbeddingResult(result)) {
      throw new OpenRouterError(
        'OpenRouter returned an invalid embedding response',
        502,
      );
    }

    const data = Array.isArray(result.data) ? result.data : [];
    return {
      data: data.map(item => {
        if (typeof item.embedding === 'string') {
          throw new OpenRouterError(
            'OpenRouter returned a base64 embedding response',
            502,
          );
        }
        return { embedding: item.embedding, index: item.index };
      }),
      model: typeof result.model === 'string' ? result.model : undefined,
    };
  } catch (error) {
    if (error instanceof RateLimitedError) {
      // A refusal from this process, not an upstream failure: the request never
      // left, and the answer the client needs is our own wait, not a rewrite of
      // what OpenRouter said.
      throw error;
    }
    throw toOpenRouterError(error);
  }
}

export {
  OPENROUTER_API_KEY_ENV_VAR,
  OpenRouterError,
  chatCompletion,
  embed,
  hasApiKey,
  redact,
  resetClient,
  resetEmbeddingLimiter,
};
