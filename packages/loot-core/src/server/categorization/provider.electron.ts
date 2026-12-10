import { join } from 'node:path';

import * as fs from '#platform/server/fs';
import { logger } from '#platform/server/log';
import { getPrefs } from '#server/prefs';
import {
  getCategorizationPlugins,
  getCategorizedTransactions,
  registerCategorizationPlugin,
  unregisterCategorizationPlugin,
} from '#server/transactions/categorization-plugins';

import { getCategorizationCategories } from './categories';
import type { EmbeddingCategorizationPlugin } from './embedding';
import { rebuildEmbeddingIndex } from './embedding-reindex';
import type {
  EnsureLlmCategorizationPlugin,
  GetLlmCategorizationStatus,
  GetLlmCategorizationSupport,
  IsLlmCategorizationSupported,
  UnregisterLlmCategorizationPlugin,
} from './provider-types';
import {
  EMBEDDING_INDEX_DIRNAME,
  getLlmCategorizationSettings,
  getLlmCategorizationSignature,
  hasOpenRouterApiKey,
} from './settings';
import { createVectraEmbeddingVectorStore } from './vector-store-vectra';

import {
  createEmbeddingLlmJudgePlugin,
  createEmbeddingPlugin,
  createLlmJudgePlugin,
  createOpenRouterLogger,
  createOpenRouterPlugin,
} from './index';

export type {
  EnsureLlmCategorizationPlugin,
  GetLlmCategorizationSettings,
  GetLlmCategorizationStatus,
  GetLlmCategorizationSupport,
  IsLlmCategorizationSupported,
  LlmCategorizationStatus,
  UnregisterLlmCategorizationPlugin,
} from './provider-types';

/**
 * Server-side registration of the default OpenRouter categorization stack.
 *
 * The stack used to be registered by the Node API process, which meant only
 * the MCP client could use it. It is registered here instead, from the
 * budget-loading path and whenever the settings change, so bank sync, imports,
 * the API and the MCP tools all share one implementation.
 */
export const DEFAULT_CATEGORIZATION_PLUGIN_ID =
  'actual-default-embedding-llm-judge';

/** loot-core runs on the server here, so the stack is always available. */
export const isLlmCategorizationSupported: IsLlmCategorizationSupported = () =>
  true;

/** This process is the one that holds the key: the answer is the environment. */
export const getLlmCategorizationSupport: GetLlmCategorizationSupport =
  async () => ({
    supported: true,
    hasApiKey: hasOpenRouterApiKey(),
  });

export { getLlmCategorizationSettings } from './settings';

export const getLlmCategorizationStatus: GetLlmCategorizationStatus =
  async () => ({
    ...(await getLlmCategorizationSettings()),
    supported: true,
  });

let registeredSignature: string | null = null;
let registeredPluginId: string | null = null;
let pendingEnsure: Promise<boolean> | null = null;
let lastSkipReason: string | null = null;

function getCurrentBudgetId(): string | null {
  const id = getPrefs()?.id;
  return typeof id === 'string' && id !== '' ? id : null;
}

/**
 * The embedding index lives next to the budget data in the server's data dir,
 * one folder per budget, so switching budgets cannot mix vector spaces.
 */
export function getEmbeddingIndexPath(budgetId: string): string {
  const dataDir = fs.getDataDir();
  if (!dataDir) {
    throw new Error(
      'The server data directory is not set; cannot store embeddings',
    );
  }
  return join(dataDir, EMBEDDING_INDEX_DIRNAME, budgetId);
}

function teardown(): void {
  if (registeredPluginId) {
    unregisterCategorizationPlugin(registeredPluginId);
  }
  registeredPluginId = null;
  registeredSignature = null;
}

/**
 * Whether the registry still holds what we last built. Someone else may have
 * cleared it (`clearCategorizationPlugins`), and a matching signature alone
 * would then leave the server believing a plugin is registered.
 */
function isRegistered(): boolean {
  return (
    registeredPluginId !== null &&
    getCategorizationPlugins().some(plugin => plugin.id === registeredPluginId)
  );
}

/**
 * Record why nothing is registered in the same diagnostic log as the calls
 * themselves. Without it, a server that never reaches OpenRouter looks
 * identical to one whose requests all failed.
 */
function logSkip(reason: string, fields: Record<string, unknown>): void {
  if (lastSkipReason === reason) {
    return;
  }
  lastSkipReason = reason;
  try {
    createOpenRouterLogger().log('plugin.skipped', fields, 'warn');
  } catch (error) {
    logger.warn('Could not write the categorization plugin log', error);
  }
}

async function buildCategorizationStack(): Promise<boolean> {
  const settings = await getLlmCategorizationSettings();
  const budgetId = getCurrentBudgetId();

  if (!settings.enabled) {
    logSkip('disabled', {
      pluginId: DEFAULT_CATEGORIZATION_PLUGIN_ID,
      hasApiKey: settings.hasApiKey,
      reason: settings.hasApiKey
        ? 'LLM categorization is disabled in the settings'
        : 'ACTUAL__OPENROUTER_API_KEY is not set',
    });
    teardown();
    return false;
  }

  if (budgetId == null) {
    logSkip('no-budget', {
      pluginId: DEFAULT_CATEGORIZATION_PLUGIN_ID,
      hasApiKey: true,
      reason: 'No budget is loaded',
    });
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
    const base = createOpenRouterPlugin({
      id: `${DEFAULT_CATEGORIZATION_PLUGIN_ID}-base`,
    });
    const embedding = createEmbeddingPlugin({
      base,
      budgetKey: budgetId,
      embeddingModel: settings.embeddingModel,
      // The index lives next to the budget, on the machine that owns it.
      vectorStore: createVectraEmbeddingVectorStore(
        getEmbeddingIndexPath(budgetId),
        { embeddingModel: settings.embeddingModel },
      ),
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
      model: settings.model,
      embeddingModel: settings.embeddingModel,
      maxTokens: settings.maxTokens,
      temperature: settings.temperature ?? null,
    });

    void rebuildDesktopEmbeddingIndex(embedding, budgetId);
    return true;
  } catch (error) {
    logger.warn('[categorization] failed to register the plugin', error);
    return false;
  }
}

/**
 * Bring the index this machine holds for a budget up to the current vector space.
 *
 * A desktop index fills as the user edits transactions, so a budget whose index
 * was built by the current prompt needs nothing here. One built by an older
 * prompt — or by a different embedding model — holds vectors a query can never
 * return, and the budget's own labelled history is the only thing that can
 * rebuild them. This runs in the background because that is a few hundred
 * embedding calls and opening a budget must not wait on them.
 */
async function rebuildDesktopEmbeddingIndex(
  embedding: EmbeddingCategorizationPlugin,
  budgetId: string,
): Promise<void> {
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
        ...result,
      });
    }
  } catch (error) {
    logger.warn(
      '[categorization] could not rebuild the embedding index',
      error,
    );
  }
}

/**
 * Register the plugin stack for the current budget and settings, rebuilding it
 * when either changed. Returns whether categorization is available.
 *
 * Concurrent callers share one in-flight registration, and a failure is logged
 * rather than thrown: opening a budget must not depend on a plugin.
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
  };
