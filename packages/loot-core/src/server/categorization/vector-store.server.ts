import type { MetadataFilter } from 'vectra';

import * as db from '#server/db';

import { EMBEDDING_VERSION } from './embedding';
import type {
  EmbeddingMetadata,
  EmbeddingVectorStore,
  EmbeddingVectorStoreResult,
} from './embedding';
import { requestServerCategorization } from './server-relay';

/**
 * The embedding index of a budget that lives in a browser.
 *
 * Retrieval is the engine's business (`embedding.ts`): it embeds a transaction and
 * asks for its nearest labelled examples, once per category. Where those vectors
 * are kept is the host's business — on a desktop, a folder next to the budget; here,
 * the Actual server the budget syncs with, which has the disk a tab does not.
 *
 * What is stored is derived data: a vector, the category id it was labelled with and
 * the fields a filter matches on. Transaction contents stay in the budget, so a
 * match comes back as an id and is read out of the local database before the judge
 * sees it.
 */

/** Matches per request; the engine asks for a handful per category. */
const HYDRATE_CHUNK = 500;

type WireMatch = {
  id: string;
  score: number;
  metadata?: Partial<EmbeddingMetadata>;
};

export type ServerEmbeddingVectorStoreOptions = {
  /** Identifies this budget's index on the server. */
  budgetKey: string;
  /**
   * The embedding model this budget is configured with.
   *
   * A different model is a different vector space, so the server is asked how many
   * of its vectors match the current model as well as the current prompt.
   */
  embeddingModel?: string;
};

export function createServerEmbeddingVectorStore(
  options: ServerEmbeddingVectorStoreOptions,
): EmbeddingVectorStore {
  const budgetKey = options.budgetKey;
  const embeddingModel = options.embeddingModel;

  async function queryBatch(
    vector: number[],
    topK: number,
    filters: readonly (MetadataFilter | undefined)[],
  ): Promise<EmbeddingVectorStoreResult[][]> {
    const data = await requestServerCategorization<{
      results?: WireMatch[][];
    }>('index/query', {
      budgetKey,
      vector,
      topK,
      filters,
    });

    const groups = Array.isArray(data?.results) ? data.results : [];
    const ids = groups.flatMap(group => group.map(match => match.id));
    const transactionJsonById = await readTransactions(ids);

    return groups.map(group =>
      group.map(match => ({
        item: {
          id: match.id,
          vector: [],
          metadata: {
            budgetKey: match.metadata?.budgetKey ?? budgetKey,
            category: match.metadata?.category ?? '',
            contentHash: match.metadata?.contentHash ?? '',
            embeddingModel: match.metadata?.embeddingModel ?? '',
            embeddingVersion:
              match.metadata?.embeddingVersion ?? String(EMBEDDING_VERSION),
            transactionId: match.id,
            transactionJson: transactionJsonById.get(match.id) ?? '',
          },
        },
        score: match.score,
      })),
    );
  }

  return {
    async ensure() {
      // The server creates the document on first write; there is nothing to
      // open here.
    },

    async upsert(item) {
      const metadata = item.metadata;
      await requestServerCategorization('index/upsert', {
        budgetKey,
        items: [
          {
            id: item.id,
            vector: item.vector,
            // The transaction JSON the desktop host stores alongside a vector is
            // left out: it is the budget's own data, and the budget keeps it.
            category: metadata.category ?? '',
            contentHash: metadata.contentHash ?? '',
            embeddingModel: metadata.embeddingModel,
            embeddingVersion: metadata.embeddingVersion,
            budgetKey: metadata.budgetKey ?? budgetKey,
          },
        ],
      });
    },

    async delete(id) {
      await requestServerCategorization('index/remove', {
        budgetKey,
        ids: [id],
      });
    },

    async query(vector, topK, filter) {
      const [results = []] = await queryBatch(vector, topK, [filter]);
      return results;
    },

    queryBatch,

    /**
     * How much the server holds for this budget, and how much of it is unusable;
     * decides whether to rebuild.
     */
    async stats() {
      const data = await requestServerCategorization<{
        count?: number;
        stale?: number;
      }>('index/state', {
        budgetKey,
        embeddingVersion: String(EMBEDDING_VERSION),
        ...(embeddingModel === undefined ? {} : { embeddingModel }),
      });
      return {
        count: typeof data?.count === 'number' ? data.count : 0,
        // A server too old to answer the question reports nothing stale, which
        // leaves the index as it is: retrieval still filters versions, so it can
        // return too few examples but never a vector from another space.
        stale: typeof data?.stale === 'number' ? data.stale : 0,
      };
    },

    /** Throw the budget's vectors away; the rebuild re-embeds them from the budget. */
    async reset() {
      await requestServerCategorization('index/reset', { budgetKey });
    },
  };
}

/**
 * The transactions a retrieval matched, read from the budget that owns them.
 *
 * An id that is no longer in the budget yields no row, and the engine drops that
 * match: a transaction the user deleted cannot be an example of anything.
 */
async function readTransactions(
  ids: readonly string[],
): Promise<Map<string, string>> {
  const unique = [
    ...new Set(ids.filter(id => typeof id === 'string' && id !== '')),
  ];
  const found = new Map<string, string>();
  if (unique.length === 0) {
    return found;
  }

  for (let i = 0; i < unique.length; i += HYDRATE_CHUNK) {
    const chunk = unique.slice(i, i + HYDRATE_CHUNK);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = await db.selectWithSchema(
      'transactions',
      `SELECT * FROM v_transactions WHERE id IN (${placeholders})`,
      chunk,
    );
    for (const row of rows) {
      found.set(row.id, JSON.stringify(row));
    }
  }

  return found;
}
