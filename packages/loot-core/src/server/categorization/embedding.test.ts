import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { CategorizationTransaction } from '#server/transactions/categorization-plugins';

import {
  createEmbeddingPlugin,
  createOpenRouterPlugin,
  createVectraEmbeddingVectorStore,
  OPENROUTER_LOG_FILE_ENV_VAR,
  serializeTransactionForEmbedding,
} from './index';
import type {
  CategorizationCategory,
  EmbeddingVectorStore,
  OpenRouterEmbeddingTransport,
} from './index';

// These tests cover embedding storage, not the OpenRouter transport; keep their
// plugin-init diagnostics out of the real /tmp log.
process.env[OPENROUTER_LOG_FILE_ENV_VAR] = 'off';

function makeTransaction(
  overrides: Partial<CategorizationTransaction> = {},
): CategorizationTransaction {
  return {
    id: 'transaction-id',
    account: 'checking',
    date: '2026-01-01',
    amount: -100,
    ...overrides,
  };
}

describe('embedding categorization plugin', () => {
  it('removes category fields while retaining other transaction fields', () => {
    const serialized = serializeTransactionForEmbedding(
      makeTransaction({
        category: 'groceries',
        subtransactions: [
          {
            id: 'child',
            account: 'checking',
            date: '2026-01-01',
            amount: -100,
            category: 'dining',
          },
        ],
      }),
    );

    expect(serialized).not.toContain('groceries');
    expect(serialized).not.toContain('dining');
    expect(serialized).toContain('transaction-id');
    expect(serialized).toContain('child');
  });

  it('keeps uncategorized transactions out of the embedding index', async () => {
    const indexPath = await mkdtemp(join(tmpdir(), 'actual-embeddings-'));
    const embed = vi.fn<OpenRouterEmbeddingTransport>(async ({ model }) => ({
      data: [{ embedding: [1, 0] }],
      model,
    }));
    const base = createOpenRouterPlugin({
      transport: async () => ({ choices: [] }),
      embeddingTransport: embed,
    });
    const plugin = createEmbeddingPlugin({
      base,
      vectorStore: createVectraEmbeddingVectorStore(indexPath),
    });

    try {
      await plugin.indexTransaction(
        makeTransaction({
          id: 'previously-categorized',
          category: 'groceries',
        }),
      );
      expect(await plugin.vectorStore.query([1, 0], 10)).toHaveLength(1);

      await plugin.indexTransaction(
        makeTransaction({ id: 'previously-categorized', category: null }),
      );
      await plugin.indexTransaction(
        makeTransaction({ id: 'never-categorized', category: null }),
      );

      expect(embed).toHaveBeenCalledOnce();
      expect(await plugin.vectorStore.query([1, 0], 10)).toEqual([]);
    } finally {
      await rm(indexPath, { recursive: true, force: true });
    }
  });

  it('indexes transactions in Vectra and returns closest examples by category', async () => {
    const indexPath = await mkdtemp(join(tmpdir(), 'actual-embeddings-'));
    const embed = vi.fn<OpenRouterEmbeddingTransport>(
      async ({ input, model }) => ({
        data: [
          {
            embedding: input.includes('coffee') ? [1, 0] : [0, 1],
          },
        ],
        model,
      }),
    );
    const base = createOpenRouterPlugin({
      transport: async () => ({ choices: [] }),
      embeddingTransport: embed,
    });
    const plugin = createEmbeddingPlugin({
      base,
      budgetKey: 'budget-a',
      vectorStore: createVectraEmbeddingVectorStore(indexPath),
    });

    const categories: CategorizationCategory[] = [
      { id: 'groceries', name: 'Groceries' },
      { id: 'dining', name: 'Dining' },
    ];

    try {
      await plugin.indexTransaction(
        makeTransaction({
          id: 'groceries-transaction',
          category: 'groceries',
          notes: 'coffee beans',
        }),
      );
      await plugin.indexTransaction(
        makeTransaction({
          id: 'dining-transaction',
          category: 'dining',
          notes: 'restaurant dinner',
        }),
      );

      await expect(
        plugin.categorize(makeTransaction(), []),
      ).resolves.toBeNull();

      const matches = await plugin.queryClosestByCategory(
        makeTransaction({ notes: 'coffee shop' }),
        categories,
        1,
      );

      expect(matches.get('groceries')).toEqual([
        expect.objectContaining({
          category: 'groceries',
          id: 'groceries-transaction',
          transaction: expect.objectContaining({ notes: 'coffee beans' }),
        }),
      ]);
      expect(matches.get('dining')).toEqual([
        expect.objectContaining({
          category: 'dining',
          id: 'dining-transaction',
          score: 0,
        }),
      ]);
      expect(embed).toHaveBeenCalledWith({
        model: 'openai/text-embedding-3-small',
        input: expect.any(String),
        provider: { zdr: true },
      });
    } finally {
      await rm(indexPath, { recursive: true, force: true });
    }
  });

  it('asks a store that can batch for one retrieval per transaction, not per category', async () => {
    const query = vi.fn(async () => []);
    const queryBatch = vi.fn<NonNullable<EmbeddingVectorStore['queryBatch']>>(
      async (_vector, _topK, filters) => filters.map(() => []),
    );
    const base = createOpenRouterPlugin({
      transport: async () => ({ choices: [] }),
      embeddingTransport: async ({ model }) => ({
        data: [{ embedding: [1, 0] }],
        model,
      }),
    });
    const plugin = createEmbeddingPlugin({
      base,
      budgetKey: 'budget-a',
      vectorStore: {
        // A store that answers everything from memory: nothing to open, write or
        // drop in this test.
        ensure: async () => undefined,
        upsert: async () => undefined,
        delete: async () => undefined,
        query,
        queryBatch,
      },
    });

    await plugin.queryClosestByCategory(
      makeTransaction(),
      [
        { id: 'groceries', name: 'Groceries' },
        { id: 'dining', name: 'Dining' },
        { id: 'transport', name: 'Transport' },
      ],
      5,
    );

    // A store kept on another machine is queried over the network: three
    // categories must not become three requests.
    expect(queryBatch).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
    expect(
      (
        queryBatch.mock.calls[0] as unknown as [
          number[],
          number,
          { $and: { category?: { $eq: string } }[] }[],
        ]
      )[2].map(
        filter =>
          filter.$and.find(clause => 'category' in clause)?.category?.$eq,
      ),
    ).toEqual(['groceries', 'dining', 'transport']);
  });

  it('falls back to one query per category for a store without batching', async () => {
    const query = vi.fn(async () => []);
    const base = createOpenRouterPlugin({
      transport: async () => ({ choices: [] }),
      embeddingTransport: async ({ model }) => ({
        data: [{ embedding: [1, 0] }],
        model,
      }),
    });
    const plugin = createEmbeddingPlugin({
      base,
      budgetKey: 'budget-a',
      vectorStore: {
        // The same, without batching: retrieval must fall back per category.
        ensure: async () => undefined,
        upsert: async () => undefined,
        delete: async () => undefined,
        query,
      },
    });

    await plugin.queryClosestByCategory(
      makeTransaction(),
      [
        { id: 'groceries', name: 'Groceries' },
        { id: 'dining', name: 'Dining' },
      ],
      5,
    );

    expect(query).toHaveBeenCalledTimes(2);
  });
});
