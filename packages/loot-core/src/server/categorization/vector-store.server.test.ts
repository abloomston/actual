import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as db from '#server/db';
import { loadMappings } from '#server/db/mappings';

import { createServerEmbeddingVectorStore } from './vector-store.server';

const requestServerCategorization = vi.hoisted(() => vi.fn());

vi.mock('./server-relay', () => ({
  requestServerCategorization,
}));

function transaction(overrides: Record<string, unknown> = {}) {
  return {
    id: 'tx-1',
    account: 'checking',
    date: '2024-01-15',
    amount: -1200,
    payee: 'payee-1',
    imported_id: 'imported-1',
    notes: 'weekly shop',
    category: 'groceries',
    ...overrides,
  };
}

describe('the server-held embedding index', () => {
  const store = createServerEmbeddingVectorStore({ budgetKey: 'budget-1' });

  beforeEach(async () => {
    requestServerCategorization.mockReset();
    requestServerCategorization.mockResolvedValue({ results: [[]] });
    await global.emptyDatabase()();
    await loadMappings();
  });

  it('sends a vector and its labels, and never the transaction itself', async () => {
    await store.upsert({
      id: 'tx-1',
      vector: [1, 2, 3],
      metadata: {
        budgetKey: 'budget-1',
        category: 'groceries',
        contentHash: 'hash-1',
        embeddingModel: 'openai/text-embedding-3-small',
        embeddingVersion: '2',
        transactionId: 'tx-1',
        transactionJson: JSON.stringify(transaction()),
      },
    });

    expect(requestServerCategorization).toHaveBeenCalledWith('index/upsert', {
      budgetKey: 'budget-1',
      items: [
        expect.not.objectContaining({ transactionJson: expect.anything() }),
      ],
    });
    const sent = requestServerCategorization.mock.calls[0][1] as {
      items: Array<Record<string, unknown>>;
    };
    expect(sent.items[0]).toMatchObject({
      id: 'tx-1',
      vector: [1, 2, 3],
      category: 'groceries',
      contentHash: 'hash-1',
      embeddingModel: 'openai/text-embedding-3-small',
      embeddingVersion: '2',
    });
    expect(JSON.stringify(sent)).not.toContain('weekly shop');
  });

  it('drops transactions the budget deleted', async () => {
    await store.delete('tx-9');

    expect(requestServerCategorization).toHaveBeenCalledWith('index/remove', {
      budgetKey: 'budget-1',
      ids: ['tx-9'],
    });
  });

  it('reports how much the server holds', async () => {
    requestServerCategorization.mockResolvedValue({ count: 12 });

    await expect(store.stats?.()).resolves.toEqual({ count: 12 });
    expect(requestServerCategorization).toHaveBeenCalledWith('index/state', {
      budgetKey: 'budget-1',
    });
  });

  describe('retrieval', () => {
    it('reads the matched transactions out of the budget', async () => {
      await db.insertAccount({ id: 'checking', name: 'Checking' });
      await db.insertCategoryGroup({ id: 'group', name: 'Expenses' });
      await db.insertCategory({
        id: 'groceries',
        name: 'Groceries',
        cat_group: 'group',
      });
      await db.insertTransaction(transaction());

      requestServerCategorization.mockResolvedValue({
        results: [
          [{ id: 'tx-1', score: 0.91, metadata: { category: 'groceries' } }],
        ],
      });

      const results = await store.queryBatch!([1, 0, 0], 5, [
        { $and: [{ category: { $eq: 'groceries' } }] },
      ]);

      expect(results[0][0].score).toBe(0.91);
      expect(results[0][0].item.id).toBe('tx-1');
      const stored = JSON.parse(results[0][0].item.metadata.transactionJson);
      expect(stored).toMatchObject({ id: 'tx-1', notes: 'weekly shop' });
    });

    it('leaves a transaction the budget no longer has without content', async () => {
      requestServerCategorization.mockResolvedValue({
        results: [[{ id: 'gone', score: 0.5, metadata: { category: 'x' } }]],
      });

      const results = await store.queryBatch!([1, 0, 0], 5, [{}]);

      expect(results[0][0].item.metadata.transactionJson).toBe('');
    });

    it('answers a single-filter query through the same path', async () => {
      requestServerCategorization.mockResolvedValue({ results: [] });

      await expect(store.query([1, 0, 0], 3, {})).resolves.toEqual([]);
      expect(requestServerCategorization).toHaveBeenCalledWith(
        'index/query',
        expect.objectContaining({ budgetKey: 'budget-1', topK: 3 }),
      );
    });
  });
});
