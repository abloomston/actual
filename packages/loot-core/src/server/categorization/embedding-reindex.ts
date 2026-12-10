import { logger } from '#platform/server/log';
import type { CategorizationTransaction } from '#server/transactions/categorization-plugins';

import { EMBEDDING_VERSION } from './embedding';
import type { EmbeddingCategorizationPlugin } from './embedding';

/**
 * Rebuilding a budget's embedding index after the thing it embeds changed.
 *
 * A vector is derived data, and it is derived from two inputs the code owns: the
 * embedding model and the text `serializeTransactionForEmbedding` produces. When
 * either changes, every vector already on file describes a transaction the current
 * stack would describe differently. They do not fail loudly — a query filters on
 * the version it wants, so an old vector simply stops being returned, and
 * categorization quietly loses its examples for everything except the
 * transactions edited since the upgrade.
 *
 * So an upgrade needs the index rebuilt, and this is where that is decided, in one
 * place both hosts share:
 *
 * - a store that reports stale vectors has them dropped (`reset`) and the budget's
 *   labelled history re-offered;
 * - a store that cannot drop them wholesale gets the same transactions re-sent,
 *   which overwrites each vector and its version in place;
 * - an index with nothing stale and something usable is left alone, because
 *   re-embedding a budget's history costs one API call per transaction and buys
 *   nothing.
 *
 * Both hosts run this in the background after registering the stack: opening a
 * budget must not wait on a few hundred embedding calls.
 */

/** How much of a budget's labelled history an index is rebuilt from. */
const REBUILD_CAP = 500;

/** Transactions embedded at a time; embedding is network-bound. */
const REBUILD_CHUNK = 25;

export type RebuildEmbeddingIndexOptions = {
  /** The embedding half of the stack: it knows how to embed and where to store. */
  plugin: Pick<
    EmbeddingCategorizationPlugin,
    'indexTransaction' | 'vectorStore'
  >;
  /**
   * The budget's transactions, most recent first.
   *
   * A function because the common case — an index that is already current — must
   * not read the budget to find that out.
   */
  transactions: () =>
    | Promise<readonly CategorizationTransaction[]>
    | readonly CategorizationTransaction[];
  /** Overrides how much history is offered, for tests and small hosts. */
  limit?: number;
};

export type EmbeddingIndexRebuild = {
  /** Why the rebuild did or did not happen. */
  status: 'current' | 'rebuilt' | 'empty';
  /** Vectors written. */
  indexed: number;
  /** Transactions whose vector could not be written. */
  failed: number;
  /** Vectors that were dropped before re-embedding. */
  discarded: number;
};
/**
 * What a vector was produced by, in words a log line can be read with.
 *
 * The pair, not just the version: switching embedding model is as much a new
 * vector space as changing what goes into the text.
 */
export function getEmbeddingVectorSpace(embeddingModel: string): string {
  return `${embeddingModel}@v${EMBEDDING_VERSION}`;
}

/**
 * Bring a budget's index up to the current vector space.
 *
 * Never throws: an index that could not be rebuilt leaves categorization working
 * the way it does today with no index at all, and the next budget open tries
 * again.
 */
export async function rebuildEmbeddingIndex(
  options: RebuildEmbeddingIndexOptions,
): Promise<EmbeddingIndexRebuild> {
  const { plugin, transactions } = options;
  const limit = options.limit ?? REBUILD_CAP;
  const store = plugin.vectorStore;

  let discarded = 0;
  let usable = 0;

  const stats = await store.stats?.().catch(error => {
    // A host that cannot say what it holds is treated as holding nothing, which
    // is how the stack decided to backfill before this existed.
    logger.warn(
      '[categorization] could not read the embedding index state',
      error,
    );
    return undefined;
  });

  if (stats) {
    const stale = stats.stale ?? 0;
    if (stale > 0) {
      discarded = stale;
      if (store.reset) {
        try {
          await store.reset();
        } catch (error) {
          // Without a reset the rebuild still works — re-sending a transaction
          // overwrites its old vector — it just leaves the unreachable rows.
          logger.warn('[categorization] could not drop the stale index', error);
        }
      }
    } else {
      usable = stats.count;
    }
  }

  if (usable > 0) {
    return { status: 'current', indexed: 0, failed: 0, discarded: 0 };
  }

  let labeled: readonly CategorizationTransaction[];
  try {
    labeled = (await transactions())
      .filter(
        transaction =>
          transaction.category != null && transaction.category !== '',
      )
      .slice(0, limit);
  } catch (error) {
    logger.warn(
      '[categorization] could not read the budget history to rebuild the embedding index',
      error,
    );
    return { status: 'empty', indexed: 0, failed: 0, discarded };
  }

  if (labeled.length === 0) {
    return { status: 'empty', indexed: 0, failed: 0, discarded };
  }

  let indexed = 0;
  let failed = 0;

  for (let i = 0; i < labeled.length; i += REBUILD_CHUNK) {
    const chunk = labeled.slice(i, i + REBUILD_CHUNK);
    const results = await Promise.all(
      chunk.map(async transaction => {
        try {
          await plugin.indexTransaction(transaction);
          return true;
        } catch (error) {
          // One transaction whose embedding fails must not abandon the rest of
          // the budget's history.
          logger.warn('[categorization] could not re-embed a transaction', {
            transactionId: transaction.id,
            error,
          });
          return false;
        }
      }),
    );
    indexed += results.filter(ok => ok).length;
    failed += results.filter(ok => !ok).length;
  }

  return { status: 'rebuilt', indexed, failed, discarded };
}
