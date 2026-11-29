import { logger } from '#platform/server/log';
import { getPrefs } from '#server/prefs';
import {
  getCategorizationPlugins,
  getCategorizedTransactions,
  registerCategorizationPlugin,
  unregisterCategorizationPlugin,
} from '#server/transactions/categorization-plugins';

import { getCategorizationCategories } from './categories';
import { createEmbeddingPlugin, EMBEDDING_VERSION } from './embedding';
import { createEmbeddingLlmJudgePlugin } from './embedding-llm-judge';
import {
  getTransactionEmbeddingContentHash,
  serializeTransactionForEmbedding,
} from './embedding-serialize';
import { createLlmJudgePlugin } from './llm-judge';
import {
  createOpenRouterBasePlugin,
  OPENROUTER_ZDR_PROVIDER_PREFERENCES,
} from './openrouter-protocol';
import type {
  OpenRouterChatResponse,
  OpenRouterEmbeddingResponse,
} from './openrouter-protocol';
import type {
  EnsureLlmCategorizationPlugin,
  GetLlmCategorizationSettings,
  GetLlmCategorizationStatus,
  GetLlmCategorizationSupport,
  IsLlmCategorizationSupported,
  UnregisterLlmCategorizationPlugin,
} from './provider-types';
import {
  createServerCallLogger,
  getServerCategorizationStatus,
  hasCategorizationServer,
  requestServerCategorization,
  resetServerCategorizationStatus,
} from './server-relay';
import {
  getLlmCategorizationSettingsWith,
  getLlmCategorizationSignature,
} from './settings';
import type { LlmCategorizationSettings } from './settings';
import { createServerEmbeddingVectorStore } from './vector-store.server';

/**
 * Platform entry point for the LLM categorization stack — the browser build.
 *
 * The stack itself (`openrouter.ts`, `embedding.ts`, `llm-judge.ts`) wants Node's
 * filesystem for its embedding index and an API key from the process environment,
 * so neither is available here. What runs instead is that same stack, built from
 * the same modules, with its two host dependencies delegated to the Actual server
 * this budget syncs with: its OpenRouter calls go through a key that never leaves
 * that server's process, and its vectors live in an index that server keeps per
 * budget. The judge prompt, the retrieval, the Zero Data Retention pinning and the
 * confidence floor the ingest acts on are loot-core's own, so a budget is
 * categorized the same way whichever host opened it.
 *
 * A budget with no server — one that lives entirely in this browser — has nothing
 * to delegate to, and stays unsupported exactly as it was.
 */

export type {
  EnsureLlmCategorizationPlugin,
  GetLlmCategorizationSettings,
  GetLlmCategorizationStatus,
  GetLlmCategorizationSupport,
  IsLlmCategorizationSupported,
  LlmCategorizationStatus,
  UnregisterLlmCategorizationPlugin,
} from './provider-types';

export const DEFAULT_CATEGORIZATION_PLUGIN_ID =
  'actual-default-embedding-llm-judge';

/**
 * Whether this build has a place to run the stack: an Actual server to ask.
 *
 * Whether that server is configured with an OpenRouter key is the asynchronous
 * answer from `getLlmCategorizationSupport` — the settings page needs the two
 * apart, because "no server" and "server without a key" need different advice.
 */
export const isLlmCategorizationSupported: IsLlmCategorizationSupported = () =>
  hasCategorizationServer();

/**
 * The settings, resolved against the server that would do the categorizing.
 *
 * The preferences are this client's — they configure the stack — but only the
 * server knows whether it holds a key, and a missing key still wins: without
 * credentials there is nothing to call.
 */
export const getLlmCategorizationSettings: GetLlmCategorizationSettings =
  async () =>
    getLlmCategorizationSettingsWith(
      (await getServerCategorizationStatus()).hasApiKey,
    );

export const getLlmCategorizationSupport: GetLlmCategorizationSupport = () =>
  getServerCategorizationStatus();

/** The settings page's answer: what the server resolves, and whether it can run. */
export const getLlmCategorizationStatus: GetLlmCategorizationStatus =
  async () => ({
    // Resolving the settings is what asks the server whether it holds a key.
    ...(await getLlmCategorizationSettings()),
    supported: isLlmCategorizationSupported(),
  });

let registeredSignature: string | null = null;
let registeredPluginId: string | null = null;
let pendingEnsure: Promise<boolean> | null = null;
let lastSkipReason: string | null = null;

/**
 * Budgets already offered to the server's index in this session.
 *
 * Keyed by budget and embedding model: a different model is a different vector
 * space, and the server cannot tell a budget that has never been embedded from
 * one whose index it has just lost.
 */
const primedBudgets = new Set<string>();

/** How much of a budget's history is offered to an empty index. */
const PRIME_CAP = 500;

/** Transactions embedded per round trip while backfilling. */
const PRIME_CHUNK = 25;

function getCurrentBudgetId(): string | null {
  const prefs = getPrefs();
  if (typeof prefs?.cloudFileId === 'string' && prefs.cloudFileId !== '') {
    return prefs.cloudFileId;
  }
  return typeof prefs?.id === 'string' && prefs.id !== '' ? prefs.id : null;
}

function isRegistered(): boolean {
  return (
    registeredPluginId !== null &&
    getCategorizationPlugins().some(plugin => plugin.id === registeredPluginId)
  );
}

function teardown(): void {
  if (registeredPluginId) {
    unregisterCategorizationPlugin(registeredPluginId);
  }
  registeredPluginId = null;
  registeredSignature = null;
}

/**
 * Record why nothing is registered, once per reason.
 *
 * A deployment where the key is missing looks identical to one where every model
 * call failed; without this the only way to tell them apart is to watch the
 * network tab.
 */
function logSkip(reason: string, detail: Record<string, unknown>): void {
  if (lastSkipReason === reason) {
    return;
  }
  lastSkipReason = reason;
  logger.warn('[categorization] plugin not registered', { reason, ...detail });
}

async function buildCategorizationStack(): Promise<boolean> {
  if (!hasCategorizationServer()) {
    logSkip('no-server', {
      reason: 'This budget is not connected to a server',
    });
    teardown();
    return false;
  }

  const support = await getServerCategorizationStatus();
  if (!support.supported || !support.hasApiKey) {
    logSkip('no-api-key', { hasApiKey: support.hasApiKey });
    teardown();
    return false;
  }

  const budgetId = getCurrentBudgetId();
  if (budgetId == null) {
    logSkip('no-budget', { hasApiKey: true, reason: 'No budget is loaded' });
    teardown();
    return false;
  }

  const settings = await getLlmCategorizationSettings();
  if (!settings.enabled) {
    logSkip('disabled', { hasApiKey: true });
    teardown();
    return false;
  }

  lastSkipReason = null;
  const signature = getLlmCategorizationSignature(settings, budgetId);
  if (signature === registeredSignature && isRegistered()) {
    return true;
  }

  teardown();

  try {
    const baseId = `${DEFAULT_CATEGORIZATION_PLUGIN_ID}-server-base`;
    const base = createOpenRouterBasePlugin({
      id: baseId,
      log: createServerCallLogger(baseId),
      sendChatCompletion: request =>
        requestServerCategorization<OpenRouterChatResponse>('chat', {
          request,
        }),
      sendEmbedding: request =>
        requestServerCategorization<OpenRouterEmbeddingResponse>('embeddings', {
          request,
        }),
    });

    const embedding = createEmbeddingPlugin({
      base,
      budgetKey: budgetId,
      embeddingModel: settings.embeddingModel,
      vectorStore: createServerEmbeddingVectorStore({ budgetKey: budgetId }),
    });

    const judge = createLlmJudgePlugin({
      base,
      categories: getCategorizationCategories,
      llmModel: settings.model,
      maxTokens: settings.maxTokens,
      ...(settings.temperature === undefined
        ? {}
        : { temperature: settings.temperature }),
    });

    const plugin = createEmbeddingLlmJudgePlugin({
      embedding,
      judge,
      id: DEFAULT_CATEGORIZATION_PLUGIN_ID,
      enabled: true,
      nearestTransactionsPerCategory: settings.nearestTransactionsPerCategory,
    });

    registerCategorizationPlugin(plugin);
    registeredPluginId = plugin.id;
    registeredSignature = signature;

    logger.info('[categorization] plugin registered', {
      pluginId: plugin.id,
      budgetId,
      host: 'server',
      model: settings.model,
      embeddingModel: settings.embeddingModel,
      maxTokens: settings.maxTokens,
      temperature: settings.temperature ?? null,
    });

    void primeEmbeddingIndex(budgetId, settings);
    return true;
  } catch (error) {
    logger.warn('[categorization] failed to register the plugin', error);
    teardown();
    return false;
  }
}

/**
 * Offer a budget's labeled history to a server whose index for it is empty.
 *
 * On a desktop the index fills up as transactions are written, and the same is
 * true here — but a server that only just started serving categorization has
 * nothing to retrieve from, and a budget with years of history would be judged on
 * its category names alone until something changed. So the most recent labeled
 * transactions are embedded once, in the background, per budget and model.
 */
async function primeEmbeddingIndex(
  budgetId: string,
  settings: LlmCategorizationSettings,
): Promise<void> {
  const marker = `${budgetId}:${settings.embeddingModel}`;
  if (primedBudgets.has(marker)) {
    return;
  }
  primedBudgets.add(marker);

  try {
    const store = createServerEmbeddingVectorStore({ budgetKey: budgetId });
    if (((await store.stats?.())?.count ?? 0) > 0) {
      return;
    }

    const labeled = (await getCategorizedTransactions()).slice(0, PRIME_CAP);
    for (let i = 0; i < labeled.length; i += PRIME_CHUNK) {
      const chunk = labeled.slice(i, i + PRIME_CHUNK);
      await Promise.all(
        chunk.map(async transaction => {
          if (!transaction.category) {
            return;
          }
          const response =
            await requestServerCategorization<OpenRouterEmbeddingResponse>(
              'embeddings',
              {
                request: {
                  model: settings.embeddingModel,
                  input: serializeTransactionForEmbedding(transaction),
                  provider: OPENROUTER_ZDR_PROVIDER_PREFERENCES,
                },
              },
            );
          const vector = response?.data?.[0]?.embedding;
          if (!vector || vector.length === 0) {
            return;
          }
          await store.upsert({
            id: transaction.id,
            vector,
            metadata: {
              budgetKey: budgetId,
              category: transaction.category,
              contentHash: getTransactionEmbeddingContentHash(transaction),
              embeddingModel: settings.embeddingModel,
              embeddingVersion: String(EMBEDDING_VERSION),
              transactionId: transaction.id,
              transactionJson: '',
            },
          });
        }),
      );
    }
  } catch (error) {
    // Backfilling is an optimization: a budget that could not be primed still
    // categorizes, and tries again the next time it is opened.
    primedBudgets.delete(marker);
    logger.warn('[categorization] could not prime the embedding index', error);
  }
}

/**
 * Register the stack for the current budget and settings, rebuilding it when
 * either changed. Resolves to whether categorization is available.
 *
 * The server is asked again on every call, so configuring a key there takes
 * effect without reopening the budget. Concurrent callers share one in-flight
 * registration, and a failure is logged rather than thrown: opening a budget must
 * not depend on a plugin.
 */
export const ensureLlmCategorizationPlugin: EnsureLlmCategorizationPlugin =
  () => {
    pendingEnsure ??= buildCategorizationStack()
      .catch(error => {
        logger.warn('[categorization] failed to prepare the plugin', error);
        teardown();
        return false;
      })
      .finally(() => {
        pendingEnsure = null;
      });
    return pendingEnsure;
  };

/** Drop the registration, e.g. when the budget is closed. */
export const unregisterLlmCategorizationPlugin: UnregisterLlmCategorizationPlugin =
  () => {
    teardown();
    // The next budget may live on a different server, and a server that stopped
    // serving categorization should be noticed rather than cached forever.
    resetServerCategorizationStatus();
    primedBudgets.clear();
  };
