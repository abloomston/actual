import { logger } from '#platform/server/log';
import { getPrefs } from '#server/prefs';
import {
  getCategorizationPlugins,
  getCategorizedTransactions,
  registerCategorizationPlugin,
  unregisterCategorizationPlugin,
} from '#server/transactions/categorization-plugins';

import { getCategorizationCategories } from './categories';
import { createEmbeddingPlugin } from './embedding';
import type { EmbeddingCategorizationPlugin } from './embedding';
import { createEmbeddingLlmJudgePlugin } from './embedding-llm-judge';
import {
  getEmbeddingVectorSpace,
  rebuildEmbeddingIndex,
} from './embedding-reindex';
import { createLlmJudgePlugin } from './llm-judge';
import { createOpenRouterBasePlugin } from './openrouter-protocol';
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
 * Budgets whose server-held index this session has already rebuilt.
 *
 * Keyed by budget and vector space (model and prompt version): a different space
 * needs its own pass, and without the marker every call that re-checks the
 * registration would offer the budget's whole history again.
 */
const rebuiltBudgets = new Set<string>();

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
      vectorStore: createServerEmbeddingVectorStore({
        budgetKey: budgetId,
        embeddingModel: settings.embeddingModel,
      }),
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

    void rebuildServerEmbeddingIndex(embedding, budgetId, settings);
    return true;
  } catch (error) {
    logger.warn('[categorization] failed to register the plugin', error);
    teardown();
    return false;
  }
}

/**
 * Bring the index this server holds for a budget up to the current vector space.
 *
 * On a desktop the index fills up as transactions are written, and the same is
 * true here — but a server that only just started serving categorization has
 * nothing to retrieve from, and a budget with years of history would be judged on
 * its category names alone until something changed. So the most recent labelled
 * transactions are embedded once, in the background, per budget and vector space.
 *
 * The same pass is what a prompt change triggers: the server reports how many of
 * its vectors came from an older prompt or a different model, those are dropped,
 * and the history is embedded again from the current text.
 */
async function rebuildServerEmbeddingIndex(
  embedding: EmbeddingCategorizationPlugin,
  budgetId: string,
  settings: LlmCategorizationSettings,
): Promise<void> {
  const marker = `${budgetId}:${getEmbeddingVectorSpace(settings.embeddingModel)}`;
  if (rebuiltBudgets.has(marker)) {
    return;
  }
  rebuiltBudgets.add(marker);

  try {
    const result = await rebuildEmbeddingIndex({
      plugin: embedding,
      // A budget switched mid-rebuild would otherwise have its transactions
      // written into the previous budget's index.
      transactions: () =>
        getCurrentBudgetId() === budgetId ? getCategorizedTransactions() : [],
    });
    if (result.status !== 'current') {
      logger.info('[categorization] embedding index rebuilt', {
        budgetId,
        vectorSpace: getEmbeddingVectorSpace(settings.embeddingModel),
        ...result,
      });
    }
  } catch (error) {
    // Rebuilding is an optimization: a budget whose index could not be rebuilt
    // still categorizes what it can, and tries again the next time it is opened.
    rebuiltBudgets.delete(marker);
    logger.warn(
      '[categorization] could not rebuild the embedding index',
      error,
    );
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
    rebuiltBudgets.clear();
  };
