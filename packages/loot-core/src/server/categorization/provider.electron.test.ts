import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as asyncStorage from '#platform/server/asyncStorage';
import {
  ensureLlmCategorizationPlugin,
  unregisterLlmCategorizationPlugin,
} from '#server/categorization/provider';
import {
  clearCategorizationPlugins,
  getCategorizationPlugins,
} from '#server/transactions/categorization-plugins';

import {
  DEFAULT_LLM_JUDGE_MAX_TOKENS,
  DEFAULT_LLM_JUDGE_MODEL,
  DEFAULT_OPENROUTER_EMBEDDING_MODEL,
  EMBEDDING_INDEX_DIRNAME,
  LLM_CATEGORIZATION_PREF_KEYS,
} from './settings';

// The plugin id the server registers, and the one the MCP tools expect to
// find. It is part of the plugin's contract, so it is spelled out here rather
// than imported from the Node-only implementation.
const PLUGIN_ID = 'actual-default-embedding-llm-judge';

const state = vi.hoisted(() => ({
  budgetId: 'budget-1' as string | null,
  log: vi.fn(),
  createVectraEmbeddingVectorStore: vi.fn((folderPath: string) => ({
    folderPath,
    ensure: vi.fn(),
    upsert: vi.fn(),
    delete: vi.fn(),
    query: vi.fn(async () => []),
  })),
  createOpenRouterLogger: vi.fn(() => ({ log: state.log })),
  createOpenRouterPlugin: vi.fn((options: { id?: string } = {}) => ({
    id: options.id ?? 'actual-openrouter-base',
    enabled: true,
    needsCategorizedTransactions: false,
    log: { log: state.log },
    categorize: vi.fn(() => null),
  })),
  createEmbeddingPlugin: vi.fn(
    (options: {
      base: { id: string };
      budgetKey?: string;
      embeddingModel?: string;
      vectorStore?: { folderPath: string };
    }) => ({
      id: `${options.base.id}-embeddings`,
      enabled: true,
      needsCategorizedTransactions: false,
      budgetKey: options.budgetKey,
      embeddingModel: options.embeddingModel,
      folderPath: options.vectorStore?.folderPath,
      categorize: vi.fn(() => null),
    }),
  ),
  createLlmJudgePlugin: vi.fn(
    (options: {
      base: { id: string };
      categories?: unknown;
      llmModel?: string;
      maxTokens?: number;
      temperature?: number;
    }) => ({
      id: `${options.base.id}-llm-judge`,
      enabled: true,
      needsCategorizedTransactions: false,
      llmModel: options.llmModel,
      maxTokens: options.maxTokens,
      temperature: options.temperature,
      categorize: vi.fn(() => null),
    }),
  ),
  createEmbeddingLlmJudgePlugin: vi.fn(
    (options: { id?: string; enabled?: boolean }) => ({
      id: options.id ?? 'composed',
      enabled: options.enabled ?? true,
      needsCategorizedTransactions: false,
      categorize: vi.fn(() => null),
    }),
  ),
}));

vi.mock('./vector-store-vectra', () => ({
  createVectraEmbeddingVectorStore: state.createVectraEmbeddingVectorStore,
}));

vi.mock('./index', () => ({
  createOpenRouterLogger: state.createOpenRouterLogger,
  createOpenRouterPlugin: state.createOpenRouterPlugin,
  createEmbeddingPlugin: state.createEmbeddingPlugin,
  createLlmJudgePlugin: state.createLlmJudgePlugin,
  createEmbeddingLlmJudgePlugin: state.createEmbeddingLlmJudgePlugin,
}));

vi.mock('#server/prefs', () => ({
  getPrefs: () => (state.budgetId ? { id: state.budgetId } : null),
}));

describe('server-side LLM categorization provider', () => {
  const originalApiKey = process.env.ACTUAL__OPENROUTER_API_KEY;
  const originalDataDir = process.env.ACTUAL_DATA_DIR;
  const storage = new Map<string, unknown>();

  function registeredPlugins() {
    return getCategorizationPlugins().map(plugin => plugin.id);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    storage.clear();
    state.budgetId = 'budget-1';
    process.env.ACTUAL__OPENROUTER_API_KEY = 'sk-or-test';
    process.env.ACTUAL_DATA_DIR = '/tmp/actual-test-data';

    vi.mocked(asyncStorage.setItem).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    vi.mocked(asyncStorage.multiSet).mockImplementation(async keyValues => {
      for (const [key, value] of keyValues) {
        storage.set(key, value);
      }
    });
    vi.mocked(asyncStorage.multiGet).mockImplementation(async keys => {
      return Object.fromEntries(
        keys.map(key => [key, storage.get(key)]),
      ) as Awaited<ReturnType<typeof asyncStorage.multiGet>>;
    });
    vi.mocked(asyncStorage.multiRemove).mockImplementation(async keys => {
      for (const key of keys) {
        storage.delete(key);
      }
    });

    unregisterLlmCategorizationPlugin();
  });

  afterEach(async () => {
    unregisterLlmCategorizationPlugin();
    await asyncStorage.multiRemove([...LLM_CATEGORIZATION_PREF_KEYS]);

    if (originalApiKey === undefined) {
      delete process.env.ACTUAL__OPENROUTER_API_KEY;
    } else {
      process.env.ACTUAL__OPENROUTER_API_KEY = originalApiKey;
    }
    if (originalDataDir === undefined) {
      delete process.env.ACTUAL_DATA_DIR;
    } else {
      process.env.ACTUAL_DATA_DIR = originalDataDir;
    }
  });

  it('registers the stack for the loaded budget when a key is present', async () => {
    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(true);

    expect(registeredPlugins()).toEqual([PLUGIN_ID]);
    expect(state.createEmbeddingPlugin).toHaveBeenCalledWith(
      expect.objectContaining({
        budgetKey: 'budget-1',
        embeddingModel: DEFAULT_OPENROUTER_EMBEDDING_MODEL,
      }),
    );
    // The index lives next to the budget, one folder per budget, so switching
    // budgets cannot mix vector spaces.
    expect(state.createVectraEmbeddingVectorStore).toHaveBeenCalledWith(
      `/tmp/actual-test-data/${EMBEDDING_INDEX_DIRNAME}/budget-1`,
    );
    expect(state.createLlmJudgePlugin).toHaveBeenCalledWith(
      expect.objectContaining({ llmModel: DEFAULT_LLM_JUDGE_MODEL }),
    );
    expect(state.createLlmJudgePlugin.mock.calls[0][0].categories).toBeTypeOf(
      'function',
    );
  });

  it('keeps the embedding index inside the server data dir per budget', async () => {
    await ensureLlmCategorizationPlugin();

    state.budgetId = 'budget-2';
    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(true);

    expect(state.createEmbeddingPlugin).toHaveBeenLastCalledWith(
      expect.objectContaining({ budgetKey: 'budget-2' }),
    );
    expect(state.createVectraEmbeddingVectorStore).toHaveBeenLastCalledWith(
      `/tmp/actual-test-data/${EMBEDDING_INDEX_DIRNAME}/budget-2`,
    );
    expect(registeredPlugins()).toEqual([PLUGIN_ID]);
  });

  it('refuses to register without a server data dir', async () => {
    delete process.env.ACTUAL_DATA_DIR;

    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(false);

    expect(registeredPlugins()).toEqual([]);
    expect(state.createEmbeddingLlmJudgePlugin).not.toHaveBeenCalled();
  });

  it('does not register anything without an API key, and records why', async () => {
    delete process.env.ACTUAL__OPENROUTER_API_KEY;

    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(false);

    expect(registeredPlugins()).toEqual([]);
    expect(state.createOpenRouterPlugin).not.toHaveBeenCalled();
    expect(state.log).toHaveBeenCalledWith(
      'plugin.skipped',
      expect.objectContaining({
        pluginId: PLUGIN_ID,
        hasApiKey: false,
        reason: 'ACTUAL__OPENROUTER_API_KEY is not set',
      }),
      'warn',
    );
  });

  it('stays off when the setting says so, even with a key', async () => {
    await asyncStorage.setItem('llm-categorization-enabled', false);

    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(false);
    expect(registeredPlugins()).toEqual([]);

    await asyncStorage.setItem('llm-categorization-enabled', true);
    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(true);
    expect(registeredPlugins()).toEqual([PLUGIN_ID]);
  });

  it('passes the configured model, token budget and temperature through', async () => {
    await asyncStorage.multiSet([
      ['llm-categorization-model', 'openai/gpt-5-mini'],
      ['llm-categorization-embedding-model', 'openai/text-embedding-3-large'],
      ['llm-categorization-max-tokens', 4000],
      ['llm-categorization-temperature', 0.2],
    ]);

    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(true);

    expect(state.createLlmJudgePlugin).toHaveBeenCalledWith(
      expect.objectContaining({
        llmModel: 'openai/gpt-5-mini',
        maxTokens: 4000,
        temperature: 0.2,
      }),
    );
    expect(state.createEmbeddingPlugin).toHaveBeenCalledWith(
      expect.objectContaining({
        embeddingModel: 'openai/text-embedding-3-large',
      }),
    );
  });

  it('omits the temperature unless it was configured', async () => {
    await ensureLlmCategorizationPlugin();

    expect(
      state.createLlmJudgePlugin.mock.calls[0][0].temperature,
    ).toBeUndefined();
    expect(state.createLlmJudgePlugin.mock.calls[0][0].maxTokens).toBe(
      DEFAULT_LLM_JUDGE_MAX_TOKENS,
    );
  });

  it('rebuilds on a settings change and never registers twice', async () => {
    await ensureLlmCategorizationPlugin();
    await ensureLlmCategorizationPlugin();

    expect(state.createEmbeddingLlmJudgePlugin).toHaveBeenCalledTimes(1);

    await asyncStorage.setItem('llm-categorization-model', 'x/y');
    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(true);

    expect(state.createEmbeddingLlmJudgePlugin).toHaveBeenCalledTimes(2);
    expect(registeredPlugins()).toEqual([PLUGIN_ID]);
  });

  it('re-registers after the plugin registry was cleared elsewhere', async () => {
    await ensureLlmCategorizationPlugin();
    clearCategorizationPlugins();

    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(true);

    expect(registeredPlugins()).toEqual([PLUGIN_ID]);
    expect(state.createEmbeddingLlmJudgePlugin).toHaveBeenCalledTimes(2);
  });

  it('rebuilds when a different budget is loaded', async () => {
    await ensureLlmCategorizationPlugin();

    state.budgetId = 'budget-2';
    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(true);

    expect(state.createEmbeddingLlmJudgePlugin).toHaveBeenCalledTimes(2);
    expect(registeredPlugins()).toEqual([PLUGIN_ID]);
  });

  it('registers nothing while no budget is loaded', async () => {
    state.budgetId = null;

    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(false);

    expect(registeredPlugins()).toEqual([]);
    expect(state.createOpenRouterPlugin).not.toHaveBeenCalled();
  });

  it('drops the registration when the budget closes', async () => {
    await ensureLlmCategorizationPlugin();
    expect(registeredPlugins()).toEqual([PLUGIN_ID]);

    unregisterLlmCategorizationPlugin();
    expect(registeredPlugins()).toEqual([]);

    // And it can be built again for the next budget.
    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(true);
    expect(registeredPlugins()).toEqual([PLUGIN_ID]);
  });
});
