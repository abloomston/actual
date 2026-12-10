import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { CategorizationTransaction } from '#server/transactions/categorization-plugins';

import {
  createEmbeddingPlugin,
  createOpenRouterPlugin,
  createVectraEmbeddingVectorStore,
  DEFAULT_OPENROUTER_EMBEDDING_MODEL,
  EMBEDDING_VERSION,
  getTransactionEmbeddingContentHash,
  OPENROUTER_LOG_FILE_ENV_VAR,
  serializeTransactionForEmbedding,
} from './index';
import type {
  CategorizationCategory,
  EmbeddingVectorStore,
  EmbeddingVectorStoreItem,
  OpenRouterEmbeddingRequest,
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

/**
 * A bank-imported transaction of the shape `v_transactions` returns: all 21
 * fields, including the identifiers, flags and the `raw_synced_data` blob a sync
 * writes. Synthetic, but the same size as the real thing — 918 characters, of
 * which `raw_synced_data` is more than half — because that ratio is what the
 * embedding input is trimmed from.
 */
function importedTransaction(
  overrides: Partial<CategorizationTransaction> = {},
): CategorizationTransaction {
  return {
    account: '00000000-0000-4000-8000-000000000001',
    amount: 2500,
    cleared: false,
    date: '2025-07-14',
    error: null,
    id: '00000000-0000-4000-8000-000000000002',
    imported_id: 'TRN-00000000-0000-4000-8000-000000000003',
    imported_payee: 'Test Merchant One',
    is_child: false,
    is_parent: false,
    notes: 'TEST MERCHANT ONE #00001',
    parent_id: null,
    payee: '00000000-0000-4000-8000-000000000004',
    raw_synced_data:
      '{"booked":false,"sortOrder":1752493400,"date":"2025-07-14","payeeName":"Test Merchant One","notes":"TEST MERCHANT ONE #00001","transactionAmount":{"amount":"25.00","currency":"USD"},"transactionId":"TRN-00000000-0000-4000-8000-000000000003","transactedDate":"2025-07-14","account":"00000000-0000-4000-8000-000000000001","cleared":false,"amount":"25.00","imported_payee":"Test Merchant One","payee":"00000000-0000-4000-8000-000000000004"}',
    reconciled: false,
    schedule: null,
    sort_order: 1752493400000,
    starting_balance_flag: false,
    tombstone: false,
    transfer_id: null,
    ...overrides,
    // A row read out of `v_transactions` carries SQL nulls in the columns the
    // entity types as optional, which the type below does not admit.
  } as unknown as CategorizationTransaction;
}

describe('embedding categorization plugin', () => {
  it('embeds only the fields that say what the transaction was', () => {
    const serialized = serializeTransactionForEmbedding(
      importedTransaction({ category: 'bars' }),
    );

    expect(serialized).toBe(
      JSON.stringify({
        amount: 2500,
        date: '2025-07-14',
        imported_payee: 'Test Merchant One',
        notes: 'TEST MERCHANT ONE #00001',
      }),
    );
    // Over half the record is the synced blob re-stating fields the record already
    // has, and most of the rest is identifiers and flags. Everything left in the
    // embedding is something a model can read.
    expect(JSON.stringify(importedTransaction()).length).toBeGreaterThan(900);
    expect(serialized.length).toBeLessThan(
      JSON.stringify(importedTransaction()).length / 4,
    );
  });

  it('leaves identifiers, flags and synced payloads out of the embedding', () => {
    const serialized = serializeTransactionForEmbedding(importedTransaction());

    for (const dropped of [
      'raw_synced_data',
      '00000000-0000-4000',
      'TRN-00000000',
      '1752493400',
      'sort_order',
      'booked',
      'tombstone',
      'reconciled',
      'starting_balance_flag',
      'is_parent',
      'transfer_id',
      'schedule',
      'category',
    ]) {
      expect(serialized).not.toContain(dropped);
    }
  });

  it('removes category fields while retaining what describes the purchase', () => {
    const serialized = serializeTransactionForEmbedding(
      makeTransaction({
        category: 'groceries',
        notes: 'coffee beans',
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
    expect(serialized).not.toContain('child');
    expect(serialized).toContain('coffee beans');
  });

  it('writes the same text for the same content, whichever fields a row carried', () => {
    const fromView = importedTransaction();
    const fromAClient = {
      notes: 'TEST MERCHANT ONE #00001',
      imported_payee: 'Test Merchant One',
      date: '2025-07-14',
      amount: 2500,
    } as CategorizationTransaction;
    expect(serializeTransactionForEmbedding(fromAClient)).toBe(
      serializeTransactionForEmbedding(fromView),
    );
    expect(getTransactionEmbeddingContentHash(fromAClient)).toBe(
      getTransactionEmbeddingContentHash(fromView),
    );

    // Marking the transaction cleared, reconciled or booked changes nothing about
    // what it was, so its vector stays current and it is never re-embedded.
    expect(
      getTransactionEmbeddingContentHash(
        importedTransaction({
          cleared: true,
          reconciled: true,
          sort_order: 1,
          raw_synced_data: '{"booked":true,"postedDate":"2025-07-15"}',
        }),
      ),
    ).toBe(getTransactionEmbeddingContentHash(fromView));
  });

  it('treats a missing, null and blank optional field as the same thing', () => {
    const withoutNotes = serializeTransactionForEmbedding(
      importedTransaction({ notes: undefined }),
    );

    for (const blank of [null, '', '   ']) {
      expect(
        serializeTransactionForEmbedding(
          importedTransaction({ notes: blank as string }),
        ),
      ).toBe(withoutNotes);
    }
    expect(withoutNotes).not.toContain('notes');
    expect(withoutNotes).toContain('Test Merchant One');
  });

  it('refuses to embed a transaction it cannot describe', () => {
    // A required field going missing means the record changed shape under us, and
    // an embedding quietly built from half a transaction is a worse outcome than
    // an error saying so.
    expect(() =>
      serializeTransactionForEmbedding(
        makeTransaction({ amount: undefined as unknown as number }),
      ),
    ).toThrow(/amount/);

    expect(() =>
      serializeTransactionForEmbedding(
        makeTransaction({ date: null as unknown as string }),
      ),
    ).toThrow(/date/);

    expect(() =>
      serializeTransactionForEmbedding(makeTransaction({ amount: Number.NaN })),
    ).toThrow(/finite/);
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

  describe('a file-backed index', () => {
    function embeddingPlugin(vectorStore: EmbeddingVectorStore) {
      const base = createOpenRouterPlugin({
        transport: async () => ({ choices: [] }),
        embeddingTransport: async ({ model }) => ({
          data: [{ embedding: [1, 0] }],
          model,
        }),
      });
      return createEmbeddingPlugin({
        base,
        budgetKey: 'budget-a',
        embeddingModel: DEFAULT_OPENROUTER_EMBEDDING_MODEL,
        vectorStore,
      });
    }

    it('knows which of its vectors a query can still return', async () => {
      const indexPath = await mkdtemp(join(tmpdir(), 'actual-embeddings-'));
      const store = createVectraEmbeddingVectorStore(indexPath, {
        embeddingModel: DEFAULT_OPENROUTER_EMBEDDING_MODEL,
      });
      const plugin = embeddingPlugin(store);

      try {
        await expect(store.stats?.()).resolves.toEqual({ count: 0, stale: 0 });

        await plugin.indexTransaction(
          makeTransaction({ id: 'kept', category: 'groceries' }),
        );
        // A vector written by the prompt before this one: retrieval filters it out,
        // so it is dead weight that has to be counted, not quietly kept.
        await store.upsert({
          id: 'from-an-older-prompt',
          vector: [0, 1],
          metadata: {
            ...metadataFor('from-an-older-prompt'),
            embeddingVersion: String(EMBEDDING_VERSION - 1),
          },
        });
        // A vector from a different embedding model is a different space too.
        await store.upsert({
          id: 'from-another-model',
          vector: [0, 1],
          metadata: {
            ...metadataFor('from-another-model'),
            embeddingModel: 'openai/text-embedding-3-large',
          },
        });

        await expect(store.stats?.()).resolves.toEqual({ count: 3, stale: 2 });

        // Retrieval asks for the neighbourhood of a vector among a category's
        // labelled examples, and the stale ones are not in that answer.
        const categories: CategorizationCategory[] = [
          { id: 'groceries', name: 'Groceries' },
        ];
        const matches = await plugin.queryClosestByCategory(
          makeTransaction({ notes: 'coffee' }),
          categories,
          5,
        );
        expect(matches.get('groceries')?.map(match => match.id)).toEqual([
          'kept',
        ]);

        await store.reset?.();

        expect((await store.stats?.())?.count).toBe(0);
        // The store is still usable afterwards: a reset recreates the index it
        // deleted, rather than leaving a path the next write would fail on.
        await plugin.indexTransaction(
          makeTransaction({ id: 'rebuilt', category: 'groceries' }),
        );
        const after = await plugin.queryClosestByCategory(
          makeTransaction({ notes: 'coffee' }),
          categories,
          5,
        );
        expect(after.get('groceries')?.map(match => match.id)).toEqual([
          'rebuilt',
        ]);
        await expect(store.stats?.()).resolves.toEqual({ count: 1, stale: 0 });
      } finally {
        await rm(indexPath, { recursive: true, force: true });
      }
    });

    it('embeds the text the serializer produces, and nothing else', async () => {
      const embed = vi.fn<OpenRouterEmbeddingTransport>(
        async ({ input, model }) => ({
          data: [{ embedding: input.includes('Merchant') ? [1, 0] : [0, 1] }],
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
        vectorStore: {
          ensure: async () => undefined,
          upsert: async () => undefined,
          delete: async () => undefined,
          query: async () => [],
        },
      });

      await plugin.indexTransaction(
        importedTransaction({ category: 'bars' }) as CategorizationTransaction,
      );

      const [request] = embed.mock.calls[0] as [OpenRouterEmbeddingRequest];
      expect(JSON.parse(request.input)).toEqual({
        amount: 2500,
        date: '2025-07-14',
        imported_payee: 'Test Merchant One',
        notes: 'TEST MERCHANT ONE #00001',
      });
    });
  });
});

function metadataFor(id: string): EmbeddingVectorStoreItem['metadata'] {
  return {
    budgetKey: 'budget-a',
    category: 'groceries',
    contentHash: `hash-${id}`,
    embeddingModel: DEFAULT_OPENROUTER_EMBEDDING_MODEL,
    embeddingVersion: String(EMBEDDING_VERSION),
    transactionId: id,
    transactionJson: JSON.stringify(makeTransaction({ id })),
  };
}
