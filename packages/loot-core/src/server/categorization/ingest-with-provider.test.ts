import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as asyncStorage from '#platform/server/asyncStorage';
import * as db from '#server/db';
import { loadMappings } from '#server/db/mappings';
import {
  clearCategorizationPlugins,
  getCategorizationPlugins,
} from '#server/transactions/categorization-plugins';
import { loadRules } from '#server/transactions/transaction-rules';

import { autoCategorizeIngestedTransactions } from './on-ingest';
import { LLM_CATEGORIZATION_PREF_KEYS } from './settings';

// Only the OpenRouter layer is faked: the provider, the plugin registry and the
// ingest hook all run for real, which is what "the stack executes server side"
// means. No request is made because the transports are never constructed.
const categorize = vi.hoisted(() => vi.fn());

vi.mock('./index', () => ({
  createOpenRouterLogger: () => ({ log: vi.fn() }),
  createOpenRouterPlugin: (options: { id?: string } = {}) => ({
    id: options.id ?? 'base',
    enabled: true,
    needsCategorizedTransactions: false,
    categorize: () => null,
  }),
  createEmbeddingPlugin: (options: { base: { id: string } }) => ({
    ...options.base,
    id: `${options.base.id}-embeddings`,
  }),
  createLlmJudgePlugin: (options: { base: { id: string } }) => ({
    ...options.base,
    id: `${options.base.id}-llm-judge`,
  }),
  createEmbeddingLlmJudgePlugin: (options: { id?: string }) => ({
    id: options.id ?? 'composed',
    enabled: true,
    needsCategorizedTransactions: false,
    categorize,
  }),
}));

vi.mock('#server/prefs', () => ({
  getPrefs: () => ({ id: 'budget-1' }),
}));

describe('categorizing an ingest with the server-side plugin stack', () => {
  const originalApiKey = process.env.ACTUAL__OPENROUTER_API_KEY;
  const originalDataDir = process.env.ACTUAL_DATA_DIR;
  const storage = new Map<string, unknown>();

  beforeEach(async () => {
    categorize.mockReset();
    storage.clear();
    process.env.ACTUAL__OPENROUTER_API_KEY = 'sk-or-not-a-real-key';
    process.env.ACTUAL_DATA_DIR = '/tmp/actual-test-data';

    vi.mocked(asyncStorage.setItem).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    vi.mocked(asyncStorage.multiGet).mockImplementation(async keys => {
      return Object.fromEntries(
        keys.map(key => [key, storage.get(key)]),
      ) as Awaited<ReturnType<typeof asyncStorage.multiGet>>;
    });

    await global.emptyDatabase()();
    await loadMappings();
    await loadRules();
    clearCategorizationPlugins();

    await db.insertAccount({ id: 'checking', name: 'Checking' });
    await db.insertCategoryGroup({ id: 'group', name: 'Expenses' });
    await db.insertCategory({
      id: 'groceries',
      name: 'Groceries',
      cat_group: 'group',
    });
    await db.insertTransaction({
      id: 'ingested',
      account: 'checking',
      date: '2024-01-15',
      amount: -1200,
      category: null,
    });
  });

  afterEach(async () => {
    clearCategorizationPlugins();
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

  it('registers the stack and saves the predicted category', async () => {
    categorize.mockResolvedValue({
      category: 'groceries',
      confidence: 0.85,
      reasoning: 'Groceries',
    });

    const results = await autoCategorizeIngestedTransactions(['ingested']);

    expect(results[0].status).toBe('categorized');
    expect(getCategorizationPlugins().map(p => p.id)).toEqual([
      'actual-default-embedding-llm-judge',
    ]);
    expect(await db.getTransaction('ingested')).toMatchObject({
      category: 'groceries',
    });
  });

  it('runs the plugin with the ingested transaction', async () => {
    categorize.mockResolvedValue({
      category: 'groceries',
      confidence: 0.85,
    });

    await autoCategorizeIngestedTransactions(['ingested']);

    expect(categorize).toHaveBeenCalledTimes(1);
    const [transaction] = categorize.mock.calls[0];
    expect(transaction).toMatchObject({
      id: 'ingested',
      account: 'checking',
      amount: -1200,
    });
  });

  it('asks the plugin for its own references instead of a full history', async () => {
    categorize.mockResolvedValue(null);

    await autoCategorizeIngestedTransactions(['ingested']);

    // The composed plugin reads its neighbors from the embedding index, so the
    // registry must not hand it every categorized transaction.
    expect(categorize).toHaveBeenCalledTimes(1);
    expect(categorize.mock.calls[0][1]).toEqual([]);
  });

  it('does not categorize when the setting is turned off', async () => {
    storage.set('llm-categorization-enabled', false);
    categorize.mockResolvedValue({
      category: 'groceries',
      confidence: 0.85,
    });

    expect(await autoCategorizeIngestedTransactions(['ingested'])).toEqual([]);
    expect(categorize).not.toHaveBeenCalled();
    expect(getCategorizationPlugins()).toEqual([]);
  });
});
