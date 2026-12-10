import { join } from 'node:path';

import { LocalIndex } from 'vectra';

import { EMBEDDING_VERSION } from './embedding';
import type { EmbeddingMetadata, EmbeddingVectorStore } from './embedding';

/**
 * The vector store of a host that runs loot-core in its own process.
 *
 * This is the file-backed half of the categorization engine: Vectra keeps the
 * index next to the budget on the machine that owns it, so the desktop server and
 * the Node API client embed a budget's transactions once and reuse them. It lives
 * apart from `embedding.ts` because a browser has no such filesystem — the engine
 * must stay importable there without dragging Node's `fs` along with it.
 */

export const DEFAULT_EMBEDDING_INDEX_PATH = join(
  process.cwd(),
  '.actual-categorization-embeddings',
);

export type VectraEmbeddingVectorStoreOptions = {
  /**
   * The embedding model this budget is configured with.
   *
   * A different model is a different vector space, so the store needs to know the
   * current one to tell which of its vectors are stale. Left out, only the prompt
   * version is checked.
   */
  embeddingModel?: string;
};

/**
 * Creates a persistent vector store backed by the file-based Vectra package.
 * Full transaction JSON is stored as non-indexed metadata; filterable fields
 * remain in the index itself.
 */
export function createVectraEmbeddingVectorStore(
  folderPath: string = DEFAULT_EMBEDDING_INDEX_PATH,
  options: VectraEmbeddingVectorStoreOptions = {},
): EmbeddingVectorStore {
  const embeddingModel = options.embeddingModel;
  const index = new LocalIndex<EmbeddingMetadata>(folderPath);
  let ensurePromise: Promise<void> | undefined;

  function create(): Promise<void> {
    return (async () => {
      if (!(await index.isIndexCreated())) {
        await index.createIndex({
          version: 1,
          metadata_config: {
            indexed: [
              'budgetKey',
              'category',
              'contentHash',
              'embeddingModel',
              'embeddingVersion',
              'transactionId',
            ],
          },
        });
      }
    })();
  }

  async function ensure(): Promise<void> {
    ensurePromise ??= create();
    await ensurePromise;
  }

  return {
    ensure,
    async upsert(item) {
      await ensure();
      await index.upsertItem(item);
    },
    async delete(id) {
      await ensure();
      await index.deleteItem(id);
    },
    async stats() {
      await ensure();
      const items = await index.listItems();
      let stale = 0;
      for (const item of items) {
        if (
          item.metadata.embeddingVersion !== String(EMBEDDING_VERSION) ||
          (embeddingModel !== undefined &&
            item.metadata.embeddingModel !== embeddingModel)
        ) {
          stale++;
        }
      }
      return { count: items.length, stale };
    },
    /**
     * Drop the index and start a fresh one at the same path.
     *
     * Called when the vectors on file came from an older prompt or model; the
     * budget's own history is what rebuilds them.
     */
    async reset() {
      await index.deleteIndex();
      ensurePromise = undefined;
      await ensure();
    },
    async query(vector, topK, filter) {
      await ensure();
      const results = await index.queryItems<EmbeddingMetadata>(
        vector,
        '',
        topK,
        filter,
      );
      return results.map(result => ({
        item: {
          id: result.item.id,
          vector: result.item.vector,
          metadata: result.item.metadata,
        },
        score: result.score,
      }));
    },
  };
}
