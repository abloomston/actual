import type { OpenRouter } from '@openrouter/sdk';
import type { ChatRequest } from '@openrouter/sdk/models';

import type {
  CategorizationPlugin,
  CategorizationTransaction,
} from '#server/transactions/categorization-plugins';

import type { OpenRouterLogger } from './openrouter-log';

/**
 * What an OpenRouter request for categorization looks like, and the base plugin
 * that carries it.
 *
 * These live apart from `openrouter.ts` because they are the whole contract the
 * embedding and judge layers need, while `openrouter.ts` is the part that needs
 * the SDK and a key. A host that cannot hold a key — a browser talking to its
 * Actual server — builds the same plugins over a different transport, and must
 * not become a bundle that contains the SDK for it.
 */

export type OpenRouterZdrProviderPreferences = {
  readonly zdr: true;
};

/**
 * Pin every request to a Zero Data Retention endpoint.
 *
 * The documented contract of the plugins is to fail rather than fall back to a
 * retaining endpoint — see `OPENROUTER-ZDR.md` next to this file.
 */
export const OPENROUTER_ZDR_PROVIDER_PREFERENCES = {
  zdr: true,
} satisfies OpenRouterZdrProviderPreferences;

export type OpenRouterChatRequest = Pick<
  ChatRequest,
  | 'messages'
  | 'maxTokens'
  | 'model'
  | 'promptCacheKey'
  | 'promptCacheOptions'
  | 'reasoning'
  | 'responseFormat'
  | 'temperature'
> & {
  model: string;
  provider?: OpenRouterZdrProviderPreferences;
};

export type OpenRouterChatResponse = {
  choices: Array<{
    message: {
      content?: string | null;
      reasoning?: string | null;
    };
  }>;
};

export type OpenRouterChatTransport = (
  request: OpenRouterChatRequest,
) => Promise<OpenRouterChatResponse>;

export type OpenRouterEmbeddingRequest = {
  model: string;
  input: string;
  dimensions?: number;
  provider?: OpenRouterZdrProviderPreferences;
  user?: string;
};

export type OpenRouterEmbeddingResponse = {
  data: Array<{
    embedding: number[];
    index?: number;
  }>;
  model?: string;
};

export type OpenRouterEmbeddingTransport = (
  request: OpenRouterEmbeddingRequest,
) => Promise<OpenRouterEmbeddingResponse>;

/**
 * The plugin the embedding and judge layers are built on: two transports, a
 * diagnostics logger, and a `categorize` that declines everything.
 *
 * `openRouter` is only present on a host that runs the SDK itself; a request
 * delegated to a server has no client to own.
 */
export type OpenRouterPlugin = CategorizationPlugin & {
  readonly openRouter?: OpenRouter;
  readonly sendChatCompletion: OpenRouterChatTransport;
  readonly sendEmbedding: OpenRouterEmbeddingTransport;
  readonly log: OpenRouterLogger;
};

export type OpenRouterBasePluginOptions = {
  id: string;
  enabled?: boolean;
  openRouter?: OpenRouter;
  sendChatCompletion: OpenRouterChatTransport;
  sendEmbedding: OpenRouterEmbeddingTransport;
  log: OpenRouterLogger;
};

/**
 * The base plugin, without any opinion about where the requests go.
 *
 * The base deliberately declines every transaction: it exists to hand transports
 * and a logger to the plugins built on top of it, so one categorization pass
 * makes its OpenRouter calls through one place that can log and pin them.
 */
export function createOpenRouterBasePlugin(
  options: OpenRouterBasePluginOptions,
): OpenRouterPlugin {
  return {
    id: options.id,
    enabled: options.enabled ?? true,
    needsCategorizedTransactions: false,
    ...(options.openRouter === undefined
      ? {}
      : { openRouter: options.openRouter }),
    log: options.log,
    sendChatCompletion: options.sendChatCompletion,
    sendEmbedding: options.sendEmbedding,
    async categorize(
      _transaction: CategorizationTransaction,
      _categorizedTransactions: readonly CategorizationTransaction[],
    ) {
      return null;
    },
  };
}
