import { describe, expect, it, vi } from 'vitest';

import type { CategorizationTransaction } from '#server/transactions/categorization-plugins';

import { EMBEDDING_VERSION } from './embedding';
import type { EmbeddingVectorStore } from './embedding';
import {
  getEmbeddingVectorSpace,
  rebuildEmbeddingIndex,
} from './embedding-reindex';

function transaction(
  id: string,
  category: string | null = 'groceries',
): CategorizationTransaction {
  return {
    id,
    account: 'checking',
    date: '2026-01-01',
    amount: -100,
    category,
  };
}

/**
 * A store that reports what it holds, and counts what it is asked to do.
 *
 * `count` and `stale` are the whole of what a rebuild decision is made from, so
 * the fake is the real contract with different numbers in it.
 */
function fakeStore(options: {
  count: number;
  stale?: number;
  reset?: boolean;
  statsThrows?: boolean;
}) {
  const store: EmbeddingVectorStore = {
    ensure: vi.fn(async () => undefined),
    upsert: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
    query: vi.fn(async () => []),
    stats: vi.fn(async () => ({
      count: options.count,
      ...(options.stale === undefined ? {} : { stale: options.stale }),
    })),
  };
  if (options.reset !== false) {
    store.reset = vi.fn(async () => undefined);
  }
  if (options.statsThrows) {
    store.stats = vi.fn(async () => {
      throw new Error('the server is not reachable');
    });
  }
  return store;
}

function fakePlugin(store: EmbeddingVectorStore, failIds: string[] = []) {
  const indexTransaction = vi.fn(async (item: CategorizationTransaction) => {
    if (failIds.includes(item.id)) {
      throw new Error(`could not embed ${item.id}`);
    }
  });
  return { indexTransaction, vectorStore: store };
}

describe('rebuilding an embedding index', () => {
  it('names the vector space a version bump moves a budget into', () => {
    expect(getEmbeddingVectorSpace('openai/text-embedding-3-small')).toBe(
      `openai/text-embedding-3-small@v${EMBEDDING_VERSION}`,
    );
  });

  it('leaves an index built by the current prompt alone', async () => {
    const store = fakeStore({ count: 40, stale: 0 });
    const plugin = fakePlugin(store);
    const transactions = vi.fn(async () => [transaction('a')]);

    await expect(
      rebuildEmbeddingIndex({ plugin, transactions }),
    ).resolves.toEqual({
      status: 'current',
      indexed: 0,
      failed: 0,
      discarded: 0,
    });

    expect(transactions).not.toHaveBeenCalled();
    expect(plugin.indexTransaction).not.toHaveBeenCalled();
    expect(store.reset).not.toHaveBeenCalled();
  });

  it('drops vectors an older prompt made and embeds the history again', async () => {
    const store = fakeStore({ count: 40, stale: 40 });
    const plugin = fakePlugin(store);
    const transactions = vi.fn(async () => [
      transaction('a'),
      transaction('b'),
      transaction('c', null),
    ]);

    await expect(
      rebuildEmbeddingIndex({ plugin, transactions }),
    ).resolves.toMatchObject({ status: 'rebuilt', indexed: 2, discarded: 40 });

    expect(store.reset).toHaveBeenCalledOnce();
    // Only the labelled transactions are examples of anything, and each is
    // embedded from what the current serializer says about it.
    expect(plugin.indexTransaction.mock.calls.map(([item]) => item.id)).toEqual(
      ['a', 'b'],
    );
  });

  it('rebuilt history is what a changed embedding input is measured against', async () => {
    // The case this whole path exists for: the text a transaction is embedded
    // from changed, every vector on file came from the old one, and a query would
    // silently return only the handful of transactions edited since.
    const store = fakeStore({ count: 500, stale: 493 });
    const plugin = fakePlugin(store);

    const result = await rebuildEmbeddingIndex({
      plugin,
      transactions: async () => [transaction('a'), transaction('b')],
    });

    expect(result).toMatchObject({ status: 'rebuilt', discarded: 493 });
    expect(store.reset).toHaveBeenCalledOnce();
    expect(plugin.indexTransaction).toHaveBeenCalledTimes(2);
  });

  it('re-embeds in place when a store cannot drop its index', async () => {
    const store = fakeStore({ count: 5, stale: 5, reset: false });
    const plugin = fakePlugin(store);

    await expect(
      rebuildEmbeddingIndex({
        plugin,
        transactions: async () => [transaction('a')],
      }),
    ).resolves.toMatchObject({ status: 'rebuilt', indexed: 1 });

    // Re-sending a transaction overwrites its vector and its version, so a store
    // without a reset is still rebuilt — it just keeps the rows it can no longer
    // reach until something else clears them.
    expect(store.reset).toBeUndefined();
  });

  it('backfills a budget whose index has never been built', async () => {
    const store = fakeStore({ count: 0 });
    const plugin = fakePlugin(store);

    await expect(
      rebuildEmbeddingIndex({
        plugin,
        transactions: async () => [transaction('a'), transaction('b')],
      }),
    ).resolves.toMatchObject({ status: 'rebuilt', indexed: 2, discarded: 0 });

    expect(store.reset).not.toHaveBeenCalled();
  });

  it('has nothing to rebuild for a budget with no labelled history', async () => {
    const store = fakeStore({ count: 0 });
    const plugin = fakePlugin(store);

    await expect(
      rebuildEmbeddingIndex({
        plugin,
        transactions: async () => [
          transaction('a', null),
          transaction('b', ''),
        ],
      }),
    ).resolves.toMatchObject({ status: 'empty', indexed: 0 });

    expect(plugin.indexTransaction).not.toHaveBeenCalled();
  });

  it('offers only as much history as it is told to', async () => {
    const store = fakeStore({ count: 0 });
    const plugin = fakePlugin(store);
    const many = Array.from({ length: 60 }, (_, index) =>
      transaction(`tx-${index}`),
    );

    await expect(
      rebuildEmbeddingIndex({
        plugin,
        transactions: async () => many,
        limit: 30,
      }),
    ).resolves.toMatchObject({ indexed: 30 });
  });

  it('keeps rebuilding after a transaction it cannot embed', async () => {
    const store = fakeStore({ count: 0 });
    const plugin = fakePlugin(store, ['tx-1']);

    const result = await rebuildEmbeddingIndex({
      plugin,
      transactions: async () => [
        transaction('tx-0'),
        transaction('tx-1'),
        transaction('tx-2'),
      ],
    });

    expect(result).toMatchObject({ status: 'rebuilt', indexed: 2, failed: 1 });
    expect(plugin.indexTransaction).toHaveBeenCalledTimes(3);
  });

  it('reads the budget only when there is a chance of work, and never fails a caller', async () => {
    const unreadable = fakeStore({ count: 0, statsThrows: true });

    // A store that cannot say what it holds is treated as holding nothing, which
    // is what the stack did before this existed.
    const plugin = fakePlugin(unreadable);
    await expect(
      rebuildEmbeddingIndex({
        plugin,
        transactions: async () => [transaction('a')],
      }),
    ).resolves.toMatchObject({ status: 'rebuilt', indexed: 1 });

    // A budget that cannot be read leaves the index as it was rather than
    // surfacing an error to whoever opened it.
    await expect(
      rebuildEmbeddingIndex({
        plugin: fakePlugin(fakeStore({ count: 0 })),
        transactions: async () => {
          throw new Error('the budget is closed');
        },
      }),
    ).resolves.toMatchObject({ status: 'empty', indexed: 0 });

    await expect(
      rebuildEmbeddingIndex({
        plugin: fakePlugin(fakeStore({ count: 9, stale: 0 })),
        transactions: async () => {
          throw new Error('never called: the index is current');
        },
      }),
    ).resolves.toMatchObject({ status: 'current' });
  });
});
