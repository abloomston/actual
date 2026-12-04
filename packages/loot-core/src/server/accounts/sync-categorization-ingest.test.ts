import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import * as asyncStorage from '#platform/server/asyncStorage';
import * as db from '#server/db';
import { loadMappings } from '#server/db/mappings';
import {
  clearCategorizationPlugins,
  registerCategorizationPlugin,
} from '#server/transactions/categorization-plugins';
import type {
  CategorizationPluginResult,
  CategorizationTransaction,
} from '#server/transactions/categorization-plugins';
import { insertRule, loadRules } from '#server/transactions/transaction-rules';

import { reconcileTransactions } from './sync';

const ensurePlugin = vi.hoisted(() => vi.fn(async () => true));

// The provider builds the real OpenRouter stack; what is covered here is how
// often a sync reaches a plugin at all, and for which transactions.
vi.mock('#server/categorization/provider', async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    '#server/categorization/provider',
  );
  return {
    ...actual,
    ensureLlmCategorizationPlugin: ensurePlugin,
    unregisterLlmCategorizationPlugin: vi.fn(),
  };
});

let categorize: Mock<
  (_transaction: CategorizationTransaction) => CategorizationPluginResult
>;

function askedAbout(): string[] {
  return categorize.mock.calls
    .map(([transaction]) => transaction.id as string)
    .sort();
}

async function categoriesByIds(): Promise<Map<string, string | null>> {
  const rows = await db.all<{ id: string; category: string | null }>(
    'SELECT id, category FROM v_transactions ORDER BY id',
    [],
  );
  return new Map(rows.map(row => [row.id, row.category]));
}

describe('categorization calls made by a bank sync', () => {
  const originalApiKey = process.env.ACTUAL__OPENROUTER_API_KEY;
  let groceries: string;

  beforeEach(async () => {
    process.env.ACTUAL__OPENROUTER_API_KEY = 'sk-or-test';
    ensurePlugin.mockClear();
    ensurePlugin.mockResolvedValue(true);
    vi.mocked(asyncStorage.multiGet).mockResolvedValue(
      {} as Awaited<ReturnType<typeof asyncStorage.multiGet>>,
    );

    await global.emptyDatabase()();
    await loadMappings();
    await loadRules();
    clearCategorizationPlugins();

    await db.insertAccount({ id: 'checking', name: 'Checking' });
    await db.insertCategoryGroup({ id: 'group', name: 'Expenses' });
    groceries = await db.insertCategory({
      id: 'groceries',
      name: 'Groceries',
      cat_group: 'group',
    });
    await db.insertCategory({
      id: 'dining',
      name: 'Dining',
      cat_group: 'group',
    });

    categorize = vi.fn(
      (
        _transaction: CategorizationTransaction,
      ): CategorizationPluginResult => ({
        category: groceries,
        confidence: 0.9,
      }),
    );
    registerCategorizationPlugin({ id: 'spy-plugin', categorize });
  });

  afterEach(async () => {
    clearCategorizationPlugins();
    if (originalApiKey === undefined) {
      delete process.env.ACTUAL__OPENROUTER_API_KEY;
    } else {
      process.env.ACTUAL__OPENROUTER_API_KEY = originalApiKey;
    }
  });

  it('categorizes each transaction a sync adds, once', async () => {
    const { added } = await reconcileTransactions('checking', [
      {
        date: '2024-01-16',
        amount: -1200,
        payee_name: 'Market',
        imported_id: 'import-1',
      },
      {
        date: '2024-01-17',
        amount: -550,
        payee_name: 'Cafe',
        imported_id: 'import-2',
      },
    ]);

    expect(added).toHaveLength(2);
    expect(askedAbout()).toEqual([...added].sort());
    await expect(categoriesByIds()).resolves.toEqual(
      new Map(added.map(id => [id, groceries])),
    );
  });

  it('leaves transactions the sync only re-fetches alone, and asks about the new one', async () => {
    // The daily bank sync fetches a window of months, not just what changed.
    // Re-judging rows that are already categorized is what this must not do.
    const window = [
      {
        date: '2024-01-16',
        amount: -1200,
        payee_name: 'Market',
        imported_id: 'import-1',
      },
      {
        date: '2024-01-17',
        amount: -550,
        payee_name: 'Cafe',
        imported_id: 'import-2',
      },
    ];
    await reconcileTransactions('checking', window);
    expect(askedAbout()).toHaveLength(2);

    categorize.mockClear();
    const { added } = await reconcileTransactions('checking', [
      ...window,
      {
        date: '2024-01-18',
        amount: -900,
        payee_name: 'Fuel',
        imported_id: 'import-3',
      },
    ]);

    expect(added).toHaveLength(1);
    expect(askedAbout()).toEqual([...added]);
  });

  it('asks nothing for a preview reconciliation', async () => {
    await db.insertTransaction({
      id: 'existing',
      account: 'checking',
      date: '2024-01-10',
      amount: -700,
      category: groceries,
      imported_id: 'import-0',
    });

    const result = await reconcileTransactions(
      'checking',
      [
        {
          date: '2024-01-16',
          amount: -1200,
          payee_name: 'Market',
          imported_id: 'import-1',
        },
      ],
      { isPreview: true },
    );

    expect(result.added).toHaveLength(1);
    expect(askedAbout()).toEqual([]);
    expect([...(await categoriesByIds()).keys()]).toEqual(['existing']);
  });

  it('does not ask about a transaction a rule already categorized', async () => {
    await insertRule({
      stage: null,
      conditionsOp: 'and',
      conditions: [{ op: 'is', field: 'imported_payee', value: 'Market' }],
      actions: [{ op: 'set', field: 'category', value: groceries }],
    });
    await loadRules();

    const { added } = await reconcileTransactions('checking', [
      {
        date: '2024-01-16',
        amount: -1200,
        payee_name: 'Market',
        imported_payee: 'Market',
        imported_id: 'import-1',
      },
    ]);

    expect(added).toHaveLength(1);
    expect(askedAbout()).toEqual([]);
    await expect(categoriesByIds()).resolves.toEqual(
      new Map(added.map(id => [id, groceries])),
    );
  });

  it('does nothing when the ingest hook has no plugin to ask', async () => {
    clearCategorizationPlugins();

    const { added } = await reconcileTransactions('checking', [
      {
        date: '2024-01-16',
        amount: -1200,
        payee_name: 'Market',
        imported_id: 'import-1',
      },
    ]);

    expect(added).toHaveLength(1);
    await expect(categoriesByIds()).resolves.toEqual(
      new Map(added.map(id => [id, null])),
    );
  });
});
