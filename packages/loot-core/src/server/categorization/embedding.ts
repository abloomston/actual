import type { MetadataFilter } from 'vectra';

import type { CategorizationTransaction } from '#server/transactions/categorization-plugins';

import {
  deserializeTransaction,
  getTransactionEmbeddingContentHash,
  serializeTransactionForEmbedding,
} from './embedding-serialize';
import { OPENROUTER_ZDR_PROVIDER_PREFERENCES } from './openrouter-protocol';
import type {
  OpenRouterEmbeddingRequest,
  OpenRouterEmbeddingResponse,
  OpenRouterEmbeddingTransport,
  OpenRouterPlugin,
} from './openrouter-protocol';

export {
  deserializeTransaction,
  getTransactionEmbeddingContentHash,
  serializeTransactionForEmbedding,
};

export const DEFAULT_OPENROUTER_EMBEDDING_MODEL =
  'openai/text-embedding-3-small';
// Increment when the embedding provider/model changes, or when the fields
// `serializeTransactionForEmbedding` turns into text change. Both make the
// vectors already on file incomparable with the ones retrieval asks for, and this
// number is what a store keeps them apart by: every vector records the version
// that produced it, a query only ever sees the current one, and
// `rebuildEmbeddingIndex` drops what does not match and embeds the budget's
// history again. Bumping it without a rebuild would leave an existing budget
// with an index that answers nothing.
export const EMBEDDING_VERSION = 3;

export type EmbeddingMetadata = {
  budgetKey: string;
  category: string;
  contentHash: string;
  embeddingModel: string;
  embeddingVersion: string;
  transactionId: string;
  transactionJson: string;
};

export type EmbeddingVectorStoreItem = {
  id: string;
  vector: number[];
  metadata: EmbeddingMetadata;
};

export type EmbeddingVectorStoreResult = {
  item: EmbeddingVectorStoreItem;
  score: number;
};

/** What a host knows about the vectors it holds for one budget. */
export type EmbeddingVectorStoreStats = {
  /** Vectors on file, of any vintage. */
  count: number;
  /**
   * How many of them came from a different prompt version or embedding model,
   * and so can never be returned by a query.
   *
   * Optional: a host that keeps each vector space in a location of its own has no
   * stale vectors to count, and reports nothing.
   */
  stale?: number;
};

/**
 * Where the embedded history of a budget lives.
 *
 * Which store that is depends on the host: a server that runs loot-core indexes
 * transactions into files next to the budget (see `vector-store-vectra.ts`), a
 * browser asks the Actual server it syncs with to hold them
 * (`vector-store.server.ts`). The engine only needs these four operations, so the
 * retrieval below never has to know which host it is running on.
 */
export type EmbeddingVectorStore = {
  ensure(): Promise<void>;
  upsert(item: EmbeddingVectorStoreItem): Promise<void>;
  delete(id: string): Promise<void>;
  query(
    vector: number[],
    topK: number,
    filter?: MetadataFilter,
  ): Promise<EmbeddingVectorStoreResult[]>;
  /**
   * One vector against many filters at once.
   *
   * Optional, and used whenever it exists: retrieval asks for the neighbourhood of
   * the same vector once per category, which is a single scan of the history for a
   * store that keeps it in memory and one request per category for a store that
   * does not.
   */
  queryBatch?(
    vector: number[],
    topK: number,
    filters: readonly (MetadataFilter | undefined)[],
  ): Promise<EmbeddingVectorStoreResult[][]>;
  /**
   * How many embedded transactions the store holds, and how many of those are
   * still usable.
   *
   * Optional: a host that runs the stack for a budget it did not embed — a browser
   * asking its server — uses it to tell a budget that has never been embedded from
   * one whose index is simply up to date, and `rebuildEmbeddingIndex` uses
   * `stale` to tell an index built by the current prompt from one built by an
   * older one.
   */
  stats?(): Promise<EmbeddingVectorStoreStats>;
  /**
   * Throw away every vector this store holds for the budget.
   *
   * Optional, and only ever called on an index `stats` reported stale: what is
   * stored is derived data, re-derivable from the budget that produced it, so
   * dropping it is how a prompt change takes effect instead of lingering as
   * unreachable rows. A store without it is rebuilt in place, item by item.
   */
  reset?(): Promise<void>;
};

export type CategorizationCategory = {
  id: string;
  name: string;
  group?: string;
  note?: string;
};

export type EmbeddingMatch = {
  category: string;
  id: string;
  score: number;
  transaction: CategorizationTransaction;
};

export type EmbeddingCategorizationPlugin = OpenRouterPlugin & {
  readonly embeddingModel: string;
  readonly vectorStore: EmbeddingVectorStore;
  embedTransaction(transaction: CategorizationTransaction): Promise<number[]>;
  indexTransaction(transaction: CategorizationTransaction): Promise<void>;
  removeTransaction(transactionId: string): Promise<void>;
  queryClosestByCategory(
    transaction: CategorizationTransaction,
    categories: readonly CategorizationCategory[],
    perCategory: number,
  ): Promise<Map<string, EmbeddingMatch[]>>;
};

export type EmbeddingCategorizationPluginOptions = {
  base: OpenRouterPlugin;
  id?: string;
  enabled?: boolean;
  budgetKey?: string;
  embeddingModel?: string;
  embeddingTransport?: OpenRouterEmbeddingTransport;
  /**
   * Where the vectors live. Required, because which store is correct is a
   * property of the host rather than of the engine: an index on disk belongs to a
   * server that runs loot-core, an index on a remote machine belongs to a browser
   * that asked one.
   */
  vectorStore: EmbeddingVectorStore;
};

function metadataForTransaction(
  transaction: CategorizationTransaction,
  budgetKey: string,
  embeddingModel: string,
): EmbeddingMetadata {
  return {
    budgetKey,
    category: transaction.category ?? '',
    contentHash: getTransactionEmbeddingContentHash(transaction),
    embeddingModel,
    embeddingVersion: String(EMBEDDING_VERSION),
    transactionId: transaction.id,
    transactionJson: JSON.stringify(transaction),
  };
}

function filterForCategory(
  budgetKey: string,
  category: string,
  embeddingModel: string,
): MetadataFilter {
  return {
    $and: [
      { budgetKey: { $eq: budgetKey } },
      { category: { $eq: category } },
      { embeddingModel: { $eq: embeddingModel } },
      { embeddingVersion: { $eq: String(EMBEDDING_VERSION) } },
    ],
  };
}

/**
 * Adds embedding retrieval to an OpenRouter base plugin.
 *
 * Like the base plugin, this layer deliberately declines to categorize
 * transactions; it only exposes embedding, indexing, and nearest neighbor
 * operations for the final classifier plugin.
 */
export function createEmbeddingPlugin(
  options: EmbeddingCategorizationPluginOptions,
): EmbeddingCategorizationPlugin {
  const embeddingModel =
    options.embeddingModel ?? DEFAULT_OPENROUTER_EMBEDDING_MODEL;
  const budgetKey = options.budgetKey ?? 'default';
  const sendEmbedding =
    options.embeddingTransport ?? options.base.sendEmbedding;
  const vectorStore = options.vectorStore;

  if (!vectorStore) {
    throw new Error(
      'createEmbeddingPlugin needs a vector store: the engine does not choose where a host keeps its embeddings',
    );
  }

  async function embedText(text: string): Promise<number[]> {
    const response: OpenRouterEmbeddingResponse = await sendEmbedding({
      model: embeddingModel,
      input: text,
      provider: OPENROUTER_ZDR_PROVIDER_PREFERENCES,
    } satisfies OpenRouterEmbeddingRequest);
    const vector = response.data[0]?.embedding;
    if (!vector || vector.length === 0) {
      throw new Error('OpenRouter returned no embedding vector');
    }
    return vector;
  }

  async function embedTransaction(
    transaction: CategorizationTransaction,
  ): Promise<number[]> {
    return embedText(serializeTransactionForEmbedding(transaction));
  }

  async function indexTransaction(
    transaction: CategorizationTransaction,
  ): Promise<void> {
    if (!transaction.category) {
      await removeTransaction(transaction.id);
      return;
    }

    const vector = await embedTransaction(transaction);
    await vectorStore.upsert({
      id: transaction.id,
      vector,
      metadata: metadataForTransaction(transaction, budgetKey, embeddingModel),
    });
  }

  async function removeTransaction(transactionId: string): Promise<void> {
    await vectorStore.delete(transactionId);
  }

  async function queryClosestByCategory(
    transaction: CategorizationTransaction,
    categories: readonly CategorizationCategory[],
    perCategory: number,
  ): Promise<Map<string, EmbeddingMatch[]>> {
    if (!Number.isInteger(perCategory) || perCategory < 1) {
      throw new Error('perCategory must be a positive integer');
    }

    const vector = await embedTransaction(transaction);
    const filters = categories.map(category =>
      filterForCategory(budgetKey, category.id, embeddingModel),
    );

    // One scan when the store can answer many filters at once; the per-category
    // loop is the fallback for a store that can only do one.
    const resultsByCategory = vectorStore.queryBatch
      ? await vectorStore.queryBatch(vector, perCategory + 1, filters)
      : await Promise.all(
          filters.map(filter =>
            vectorStore.query(vector, perCategory + 1, filter),
          ),
        );

    const matches = categories.map((category, index) => {
      const categoryMatches = resultsByCategory[index]
        .filter(result => result.item.id !== transaction.id)
        .map(result => {
          const matchedTransaction = deserializeTransaction(
            result.item.metadata.transactionJson,
          );
          if (!matchedTransaction) {
            return null;
          }
          return {
            category: category.id,
            id: result.item.id,
            score: result.score,
            transaction: matchedTransaction,
          } satisfies EmbeddingMatch;
        })
        .filter((result): result is EmbeddingMatch => result !== null)
        .slice(0, perCategory);

      return [category.id, categoryMatches] as const;
    });

    return new Map(matches);
  }

  return {
    ...options.base,
    id: options.id ?? `${options.base.id}-embeddings`,
    enabled: options.enabled ?? options.base.enabled ?? true,
    embeddingModel,
    vectorStore,
    embedTransaction,
    indexTransaction,
    removeTransaction,
    queryClosestByCategory,
    async categorize() {
      return null;
    },
  };
}
