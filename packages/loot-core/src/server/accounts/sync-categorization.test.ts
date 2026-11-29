import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as db from '#server/db';
import { loadMappings } from '#server/db/mappings';
import { clearCategorizationPlugins } from '#server/transactions/categorization-plugins';
import { loadRules } from '#server/transactions/transaction-rules';

import { addTransactions, reconcileTransactions } from './sync';

const autoCategorizeIngestedTransactions = vi.hoisted(() =>
  vi.fn(async (ids: readonly string[]) => ids),
);

// The hook itself is covered by `categorization/on-ingest.test.ts`. Here the
// question is only whether the ingest paths hand it the new transactions.
vi.mock('#server/categorization/on-ingest', () => ({
  autoCategorizeIngestedTransactions,
}));

describe('categorization hook on the ingest paths', () => {
  beforeEach(async () => {
    autoCategorizeIngestedTransactions.mockClear();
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
  });

  it('runs after transactions are added', async () => {
    const ids = await addTransactions('checking', [
      { date: '2024-01-15', amount: -1200, payee_name: 'Market' },
    ]);

    expect(ids).toHaveLength(1);
    expect(autoCategorizeIngestedTransactions).toHaveBeenCalledWith(ids);
  });

  it('runs for the plain insert path too', async () => {
    const ids = await addTransactions(
      'checking',
      [{ date: '2024-01-15', amount: -1200, payee_name: 'Market' }],
      { runTransfers: false },
    );

    expect(autoCategorizeIngestedTransactions).toHaveBeenCalledWith(ids);
  });

  it('includes split children in what it asks to categorize', async () => {
    const ids = await addTransactions('checking', [
      {
        date: '2024-01-15',
        amount: -1200,
        payee_name: 'Market',
        subtransactions: [
          { date: '2024-01-15', amount: -600 },
          { date: '2024-01-15', amount: -600 },
        ],
      },
    ]);

    expect(ids).toHaveLength(3);
    const [call] = autoCategorizeIngestedTransactions.mock.calls;
    if (!call || !ids) {
      throw new Error('Expected the ingest hook to have run');
    }
    const sortIds = (values: readonly string[]) =>
      values.slice().sort((a, b) => a.localeCompare(b));
    expect(sortIds(call[0])).toEqual(sortIds(ids));
  });

  it('runs after a bank reconciliation adds transactions', async () => {
    const { added } = await reconcileTransactions('checking', [
      { date: '2024-01-16', amount: -1200, payee_name: 'Market' },
      { date: '2024-01-17', amount: -500, payee_name: 'Cafe' },
    ]);

    expect(added).toHaveLength(2);
    expect(autoCategorizeIngestedTransactions).toHaveBeenCalledWith(added);
  });

  it('does not categorize for a preview reconciliation', async () => {
    const { added } = await reconcileTransactions(
      'checking',
      [{ date: '2024-01-16', amount: -1200, payee_name: 'Market' }],
      { isPreview: true },
    );

    expect(added).toHaveLength(1);
    expect(autoCategorizeIngestedTransactions).not.toHaveBeenCalled();
    expect(
      await db.all<{ id: string }>('SELECT id FROM v_transactions', []),
    ).toHaveLength(0);
  });
});
