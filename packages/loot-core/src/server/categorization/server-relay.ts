import * as asyncStorage from '#platform/server/asyncStorage';
import { fetch } from '#platform/server/fetch';
import { logger } from '#platform/server/log';
import { getServer } from '#server/server-config';

import { describeError } from './describe-error';
import type {
  OpenRouterCallLog,
  OpenRouterLogFields,
  OpenRouterLogger,
  OpenRouterLogKind,
  OpenRouterLogLevel,
} from './openrouter-log';
import { createOpenRouterBasePlugin } from './openrouter-protocol';
import type {
  OpenRouterChatRequest,
  OpenRouterChatResponse,
  OpenRouterEmbeddingRequest,
  OpenRouterEmbeddingResponse,
  OpenRouterPlugin,
} from './openrouter-protocol';

/**
 * Asking the Actual server to make an OpenRouter request.
 *
 * The categorization stack is one implementation, in this package, and it runs
 * wherever a budget is opened. A budget opened in a browser cannot hold
 * `ACTUAL__OPENROUTER_API_KEY`, so the requests the stack makes are sent to the
 * server the budget syncs with, which adds the key and forwards them — and never
 * sends the key back. Everything else about a request (the Zero Data Retention
 * preference, the structured-output schema, the prompt-cache breakpoints) is
 * decided by the stack itself, in `openrouter.ts` and `llm-judge.ts`, exactly as
 * on a host that runs the stack in its own process.
 */

/** How long a successful capability check is trusted. */
const STATUS_TTL_MS = 5 * 60 * 1000;

/** How long a failed one is trusted, so an unreachable server is not hammered. */
const STATUS_FAILURE_TTL_MS = 30 * 1000;

/** A chat request carries the whole category catalog and its examples. */
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;

export type ServerCategorizationStatus = {
  /** Whether the connected server can run the stack at all. */
  supported: boolean;
  /** Whether that server has an OpenRouter key configured. Never the key. */
  hasApiKey: boolean;
};

const UNAVAILABLE: ServerCategorizationStatus = {
  supported: false,
  hasApiKey: false,
};

let cachedStatus: ServerCategorizationStatus | null = null;
let cachedStatusAt = 0;
let pendingStatus: Promise<ServerCategorizationStatus> | null = null;

function endpoint(path: string): string | null {
  const base = getServer()?.CATEGORIZATION_SERVER;
  if (!base) {
    return null;
  }
  return `${String(base).replace(/\/+$/, '')}/${path}`;
}

export class ServerCategorizationError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`Actual server categorization failed: ${reason}`);
    this.name = 'ServerCategorizationError';
    this.reason = reason;
  }
}

/**
 * POST one categorization request, with the session token the budget was opened
 * with. `post`-style: the server answers `{status:'ok', data}` for everything.
 */
export async function requestServerCategorization<T>(
  path: string,
  body: Record<string, unknown>,
): Promise<T> {
  const url = endpoint(path);
  if (!url) {
    throw new ServerCategorizationError('no-server');
  }

  const token = await asyncStorage.getItem('user-token');
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, token }),
  });

  const text = await response.text();
  if (text.length > MAX_REQUEST_BYTES) {
    throw new ServerCategorizationError('response-too-large');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ServerCategorizationError(`invalid-response-${response.status}`);
  }

  const envelope = parsed as {
    status?: string;
    reason?: string;
    data?: unknown;
  };
  if (!response.ok || envelope.status !== 'ok') {
    throw new ServerCategorizationError(
      String(envelope.reason ?? `http-${response.status}`),
    );
  }
  return envelope.data as T;
}

/**
 * Whether the server this budget syncs with can categorize.
 *
 * Concurrent callers share one probe, and the answer is cached: the settings page
 * and every ingest ask, and neither should pay a round trip per transaction. An
 * older server — or no server at all — simply reports itself unable, which keeps
 * a purely browser-only budget on the unsupported path it has always had.
 */
export function getServerCategorizationStatus(
  options: { force?: boolean } = {},
): Promise<ServerCategorizationStatus> {
  if (!endpoint('status')) {
    return Promise.resolve(UNAVAILABLE);
  }

  const ttl =
    cachedStatus && !cachedStatus.supported
      ? STATUS_FAILURE_TTL_MS
      : STATUS_TTL_MS;
  if (!options.force && cachedStatus && Date.now() - cachedStatusAt < ttl) {
    return Promise.resolve(cachedStatus);
  }

  pendingStatus ??= requestServerCategorization<
    Partial<ServerCategorizationStatus>
  >('status', {})
    .then(data => ({
      supported: data?.supported === true,
      hasApiKey: data?.hasApiKey === true,
    }))
    .catch(error => {
      logger.debug(
        '[categorization] the connected server cannot serve categorization',
        describeError(error),
      );
      return UNAVAILABLE;
    })
    .finally(() => {
      pendingStatus = null;
    });

  return pendingStatus.then(status => {
    cachedStatus = status;
    cachedStatusAt = Date.now();
    return status;
  });
}

/** Forget the cached capability check, e.g. when the server URL changes. */
export function resetServerCategorizationStatus(): void {
  cachedStatus = null;
  cachedStatusAt = 0;
}

/**
 * Whether this build has a server it could ask at all.
 *
 * Synchronous on purpose: it gates the cheap early exits. Whether that server is
 * configured with a key is the asynchronous answer above.
 */
export function hasCategorizationServer(): boolean {
  return endpoint('status') !== null;
}

/**
 * Diagnostics for a browser's OpenRouter calls.
 *
 * The file log a Node host writes to `/tmp` is not available here, and the
 * transaction data in a prompt should not be shipped to the server twice just to
 * be echoed back. So each call is described to the platform logger instead: the
 * same events, without the payloads.
 */
export function createServerCallLogger(pluginId: string): OpenRouterLogger {
  let seq = 0;

  const write = (
    event: string,
    fields: OpenRouterLogFields | undefined,
    level: OpenRouterLogLevel,
  ) => {
    const line = { pluginId, ...fields };
    if (level === 'error') {
      logger.warn(`[categorization] ${event}`, line);
    } else {
      logger.info(`[categorization] ${event}`, line);
    }
    return null;
  };

  const loggerMethods: OpenRouterLogger = {
    file: null,
    enabled: true,
    logContent: false,
    log: (event, fields, level = 'info') => write(event, fields, level),
    preview: () => undefined,
    start: (kind: OpenRouterLogKind, fields?: OpenRouterLogFields) => {
      seq += 1;
      const callId = `${pluginId}-${String(seq)}`;
      const startedAt = Date.now();
      write('call.start', { ...fields, callId, kind }, 'info');

      const call: OpenRouterCallLog = {
        callId,
        succeed: extra =>
          write(
            'call.done',
            { ...extra, callId, kind, durationMs: Date.now() - startedAt },
            'info',
          ),
        fail: (error, extra) =>
          write(
            'call.error',
            {
              ...extra,
              callId,
              kind,
              durationMs: Date.now() - startedAt,
              error: describeError(error),
            },
            'error',
          ),
      };
      return call;
    },
  };

  return loggerMethods;
}

export type ServerRelayOptions = {
  id: string;
  enabled?: boolean;
  log?: OpenRouterLogger;
};

/**
 * The base plugin of a categorization stack whose requests are served by the
 * Actual server this budget syncs with.
 *
 * It is the same shape `createOpenRouterPlugin` returns on a Node host — two
 * transports and a logger — with the SDK and the key left out: the requests go
 * into `requestServerCategorization` instead of out to the internet.
 */
export function createServerRelayPlugin(
  options: ServerRelayOptions,
): OpenRouterPlugin {
  const log = options.log ?? createServerCallLogger(options.id);

  const sendChatCompletion = async (
    request: OpenRouterChatRequest,
  ): Promise<OpenRouterChatResponse> => {
    const call = log.start('chat', {
      pluginId: options.id,
      model: request.model,
      messageCount: request.messages.length,
      maxTokens: request.maxTokens,
      responseFormatType: request.responseFormat?.type,
    });

    try {
      const data = await requestServerCategorization<OpenRouterChatResponse>(
        'chat',
        { request },
      );
      const choices = Array.isArray(data?.choices) ? data.choices : [];
      call.succeed({ choiceCount: choices.length });
      return { choices };
    } catch (error) {
      call.fail(error, { model: request.model });
      throw error;
    }
  };

  const sendEmbedding = async (
    request: OpenRouterEmbeddingRequest,
  ): Promise<OpenRouterEmbeddingResponse> => {
    const call = log.start('embedding', {
      pluginId: options.id,
      model: request.model,
      inputChars: request.input.length,
    });

    try {
      const data =
        await requestServerCategorization<OpenRouterEmbeddingResponse>(
          'embeddings',
          { request },
        );
      const vectors = Array.isArray(data?.data) ? data.data : [];
      call.succeed({
        model: data?.model,
        vectorCount: vectors.length,
        vectorDimensions: vectors[0]?.embedding?.length,
      });
      return { data: vectors, model: data?.model };
    } catch (error) {
      call.fail(error, { model: request.model });
      throw error;
    }
  };

  return createOpenRouterBasePlugin({
    id: options.id,
    enabled: options.enabled ?? true,
    log,
    sendChatCompletion,
    sendEmbedding,
  });
}
