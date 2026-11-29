import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as asyncStorage from '#platform/server/asyncStorage';
import * as db from '#server/db';
import { loadMappings } from '#server/db/mappings';
import {
  clearCategorizationPlugins,
  registerCategorizationPlugin,
} from '#server/transactions/categorization-plugins';
import { loadRules } from '#server/transactions/transaction-rules';
import type { TransactionEntity } from '#types/models';

import {
  autoCategorizeIngestedTransactions,
  getIneligibleTransactionReason,
  getIngestSkipReason,
} from './on-ingest';
import { LLM_CATEGORIZATION_PREF_KEYS } from './settings';

const ensurePlugin = vi.hoisted(() => vi.fn(async () => true));

// The provider builds the real OpenRouter stack; these tests cover the
// ingestion hook, which decides whether to categorize and what it saves.
vi.mock('#server/categorization/provider', async () => {
  // The real provider, with only the registration swapped: what is being tested
  // here is what the handler reports, not how the stack is built.
  const actual = await vi.importActual<Record<string, unknown>>(
    '#server/categorization/provider',
  );
  return {
    ...actual,
    ensureLlmCategorizationPlugin: ensurePlugin,
    unregisterLlmCategorizationPlugin: vi.fn(),
  };
});

async function createTestData() {
  await db.insertAccount({ id: 'checking', name: 'Checking' });
  await db.insertAccount({ id: 'savings', name: 'Savings', offbudget: 1 });
  await db.insertCategoryGroup({ id: 'group', name: 'Expenses' });
  const groceries = await db.insertCategory({
    id: 'groceries',
    name: 'Groceries',
    cat_group: 'group',
  });
  return { groceries };
}

async function insertTransaction(
  id: string,
  overrides: Partial<TransactionEntity> = {},
) {
  await db.insertTransaction({
    id,
    account: 'checking',
    date: '2024-01-15',
    amount: -1200,
    category: null,
    ...overrides,
  });
}

async function categoriesByIds() {
  const rows = await db.all<{ id: string; category: string | null }>(
    'SELECT id, category FROM v_transactions ORDER BY id',
    [],
  );
  return new Map(rows.map(row => [row.id, row.category]));
}

describe('transaction ingest categorization', () => {
  const originalApiKey = process.env.ACTUAL__OPENROUTER_API_KEY;
  const storage = new Map<string, unknown>();

  beforeEach(async () => {
    process.env.ACTUAL__OPENROUTER_API_KEY = 'sk-or-test';
    storage.clear();
    ensurePlugin.mockClear();
    ensurePlugin.mockResolvedValue(true);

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
  });

  afterEach(async () => {
    clearCategorizationPlugins();
    await asyncStorage.multiRemove([...LLM_CATEGORIZATION_PREF_KEYS]);
    if (originalApiKey === undefined) {
      delete process.env.ACTUAL__OPENROUTER_API_KEY;
    } else {
      process.env.ACTUAL__OPENROUTER_API_KEY = originalApiKey;
    }
  });

  describe('eligibility', () => {
    it('skips split parents, transfers and off-budget accounts', async () => {
      await createTestData();
      const accounts = await db.getAccounts();
      const accountsById = new Map(accounts.map(a => [a.id, a]));
      const base = {
        id: 'tx',
        account: 'checking',
        date: '2024-01-15',
        amount: -1200,
      };

      expect(
        getIneligibleTransactionReason(
          { ...base, is_parent: true },
          accountsById,
        ),
      ).toBe('Split parent transactions cannot be categorized');
      expect(
        getIneligibleTransactionReason(
          { ...base, transfer_id: 'transfer-1' },
          accountsById,
        ),
      ).toBe('Transfer transactions cannot be categorized');
      expect(
        getIneligibleTransactionReason(
          { ...base, account: 'savings' },
          accountsById,
        ),
      ).toBe('Transactions in off-budget accounts cannot be categorized');
      expect(
        getIneligibleTransactionReason(
          { ...base, account: 'nope' },
          accountsById,
        ),
      ).toBe('The transaction account could not be found');
      expect(getIneligibleTransactionReason(base, accountsById)).toBeNull();
    });

    it('also skips a transaction that is already categorized', () => {
      const accountsById = new Map<string, db.DbAccount>([
        ['checking', { id: 'checking', offbudget: 0 } as db.DbAccount],
      ]);
      const base = {
        id: 'tx',
        account: 'checking',
        date: '2024-01-15',
        amount: -1200,
      };

      expect(
        getIngestSkipReason({ ...base, category: 'groceries' }, accountsById),
      ).toBe('The transaction is already categorized');
      expect(getIngestSkipReason(base, accountsById)).toBeNull();
      expect(
        getIngestSkipReason({ ...base, category: '' }, accountsById),
      ).toBeNull();
    });
  });

  it('categorizes an uncategorized transaction and saves the prediction', async () => {
    const { groceries } = await createTestData();
    await insertTransaction('new');
    registerCategorizationPlugin({
      id: 'llm',
      categorize: () => ({ category: groceries, confidence: 0.9 }),
    });

    const results = await autoCategorizeIngestedTransactions(['new']);

    expect(results).toEqual([
      {
        transactionId: 'new',
        status: 'categorized',
        previousCategory: null,
        category: groceries,
        confidence: 0.9,
      },
    ]);
    expect((await categoriesByIds()).get('new')).toBe(groceries);
  });

  it('reports a prediction it would not save as no-suggestion', async () => {
    await createTestData();
    await insertTransaction('new');
    registerCategorizationPlugin({
      id: 'llm',
      categorize: () => ({ category: null, confidence: 0 }),
    });

    const results = await autoCategorizeIngestedTransactions(['new']);

    expect(results).toEqual([
      {
        transactionId: 'new',
        status: 'no-suggestion',
        previousCategory: null,
        category: null,
      },
    ]);
    expect((await categoriesByIds()).get('new')).toBeNull();
  });

  it('skips ineligible transactions without asking the model', async () => {
    const { groceries } = await createTestData();
    await insertTransaction('parent', { is_parent: true });
    await insertTransaction('offbudget', { account: 'savings' });
    await insertTransaction('transfer', { transfer_id: 'transfer-1' });
    await insertTransaction('done', { category: groceries });

    const categorize = vi.fn(() => ({ category: groceries, confidence: 0.9 }));
    registerCategorizationPlugin({ id: 'llm', categorize });

    const results = await autoCategorizeIngestedTransactions([
      'parent',
      'offbudget',
      'transfer',
      'done',
      'missing',
    ]);

    expect(categorize).not.toHaveBeenCalled();
    expect(results).toHaveLength(4);
    expect(results.every(result => result.status === 'skipped')).toBe(true);
    expect((await categoriesByIds()).get('done')).toBe(groceries);
  });

  it('categorizes split children but never the parent', async () => {
    const { groceries } = await createTestData();
    await insertTransaction('parent', { is_parent: true });
    await insertTransaction('child-1', { is_parent: false });
    await insertTransaction('child-2', { is_parent: false });

    registerCategorizationPlugin({
      id: 'llm',
      categorize: () => ({ category: groceries, confidence: 0.9 }),
    });

    await autoCategorizeIngestedTransactions(['parent', 'child-1', 'child-2']);

    const categories = await categoriesByIds();
    expect(categories.get('parent')).toBeNull();
    expect(categories.get('child-1')).toBe(groceries);
    expect(categories.get('child-2')).toBe(groceries);
  });

  it('does nothing when the feature is disabled, and never registers a plugin', async () => {
    const { groceries } = await createTestData();
    storage.set('llm-categorization-enabled', false);
    await insertTransaction('new');

    const categorize = vi.fn(() => ({ category: groceries, confidence: 0.9 }));
    registerCategorizationPlugin({ id: 'llm', categorize });

    expect(await autoCategorizeIngestedTransactions(['new'])).toEqual([]);
    expect(categorize).not.toHaveBeenCalled();
    expect(ensurePlugin).not.toHaveBeenCalled();
    expect((await categoriesByIds()).get('new')).toBeNull();
  });

  it('does nothing without an API key', async () => {
    const { groceries } = await createTestData();
    delete process.env.ACTUAL__OPENROUTER_API_KEY;
    await insertTransaction('new');

    const categorize = vi.fn(() => ({ category: groceries, confidence: 0.9 }));
    registerCategorizationPlugin({ id: 'llm', categorize });

    expect(await autoCategorizeIngestedTransactions(['new'])).toEqual([]);
    expect(categorize).not.toHaveBeenCalled();
  });

  it('does not categorize on ingest when that setting is off', async () => {
    const { groceries } = await createTestData();
    storage.set('llm-categorize-on-ingest', false);
    await insertTransaction('new');

    const categorize = vi.fn(() => ({ category: groceries, confidence: 0.9 }));
    registerCategorizationPlugin({ id: 'llm', categorize });

    expect(await autoCategorizeIngestedTransactions(['new'])).toEqual([]);
    expect(categorize).not.toHaveBeenCalled();
  });

  it('ignores predictions below the configured confidence floor', async () => {
    const { groceries } = await createTestData();
    storage.set('llm-categorization-min-confidence', 0.95);
    await insertTransaction('new');

    registerCategorizationPlugin({
      id: 'llm',
      categorize: () => ({ category: groceries, confidence: 0.6 }),
    });

    const results = await autoCategorizeIngestedTransactions(['new']);

    expect(results[0].status).toBe('skipped');
    expect(results[0].reason).toContain('below the minimum');
    expect((await categoriesByIds()).get('new')).toBeNull();
  });

  it('leaves the transaction untouched when the plugin fails', async () => {
    await createTestData();
    await insertTransaction('new');
    registerCategorizationPlugin({
      id: 'llm',
      categorize: () => {
        throw new Error('OpenRouter is down');
      },
    });

    const results = await autoCategorizeIngestedTransactions(['new']);

    expect(results[0].status).toBe('no-suggestion');
    expect((await categoriesByIds()).get('new')).toBeNull();
  });

  it('leaves everything alone when the plugin cannot be registered', async () => {
    await createTestData();
    await insertTransaction('new');
    ensurePlugin.mockResolvedValue(false);

    const categorize = vi.fn(() => ({
      category: 'groceries',
      confidence: 0.9,
    }));
    registerCategorizationPlugin({ id: 'llm', categorize });

    expect(await autoCategorizeIngestedTransactions(['new'])).toEqual([]);
    expect(categorize).not.toHaveBeenCalled();
  });

  it('does not teach payee rules from a model prediction', async () => {
    const { groceries } = await createTestData();
    await insertTransaction('new');
    registerCategorizationPlugin({
      id: 'llm',
      categorize: () => ({ category: groceries, confidence: 0.9 }),
    });

    await autoCategorizeIngestedTransactions(['new']);

    expect(await db.all('SELECT id FROM rules', [])).toHaveLength(0);
  });

  it('returns nothing for an empty list and for unknown ids', async () => {
    await createTestData();

    expect(await autoCategorizeIngestedTransactions([])).toEqual([]);
    expect(await autoCategorizeIngestedTransactions(['nope'])).toEqual([]);
  });
});
