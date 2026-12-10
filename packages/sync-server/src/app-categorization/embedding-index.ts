import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { config } from '#load-config';

/**
 * Where the embedding index of a budget opened in a browser lives.
 *
 * Categorization runs where the budget is, and in the web deployment that is the
 * browser: it embeds the transactions, retrieves the nearest labelled examples and
 * asks the judge to pick a category. The browser cannot hold an API key, so the
 * model calls go to this server (`openrouter.ts` next to this file); the vectors
 * they produce need a disk, so this server keeps them — one document per budget, in
 * the data directory, holding derived data only.
 *
 * A document has the vector, the category id it was labelled with, the budget key
 * and model/version fields the retrieval filters on, and a content hash so an
 * unchanged transaction is never embedded twice. Transaction contents are not
 * stored: a budget that sends its transactions for embedding gets the examples back
 * by id and reads the contents out of its own database, which is why a browser
 * staying signed out of a server it trusts still keeps its payees and notes off
 * that server's disk.
 */

/** Folder inside the server data dir holding the per-budget indexes. */
const INDEX_DIRNAME = '.actual-categorization-embeddings';

/** Items kept per budget; past this the oldest embedded entries are dropped. */
const MAX_ITEMS_PER_INDEX = 20_000;

/** Index documents held in memory at once. */
const MAX_OPEN_INDEXES = 20;

/** How long a change may stay unwritten. */
const FLUSH_DELAY_MS = 2000;

/** Longest vector accepted, as a guard on what a client can make us store. */
const MAX_VECTOR_DIMENSIONS = 8192;

/**
 * Which vector space an index is asked about.
 *
 * The server does not know what a client is configured with — the model and the
 * prompt version are the client's — so a client that wants to know how much of an
 * index it can still use says what it currently embeds with.
 */
export type IndexStateRequest = {
  embeddingVersion?: string;
  embeddingModel?: string;
};

export type IndexState = { count: number; stale: number } & IndexStateRequest;

export type IndexFilterFields = {
  budgetKey?: string;
  category?: string;
  embeddingModel?: string;
  embeddingVersion?: string;
};

export type IndexItemInput = {
  id: string;
  vector: number[];
  category: string;
  contentHash: string;
  budgetKey: string;
  embeddingModel: string;
  embeddingVersion: string;
};

export type IndexedItem = IndexItemInput & { seq: number };

/** A stored item with the similarity that put it in the results. */
export type IndexMatch = { item: IndexedItem; score: number };

type StoredItem = {
  id: string;
  c: string;
  h: string;
  b: string;
  m: string;
  e: string;
  v: string;
  s: number;
};

type Document = { version: 1; items: StoredItem[] };

const open = new Map<string, Index>();
let clock = 0;

function indexRoot(): string {
  const root = join(String(config.get('dataDir')), INDEX_DIRNAME);
  if (!existsSync(root)) {
    mkdirSync(root, { recursive: true });
  }
  return root;
}

function pathOf(namespace: string): string {
  return join(indexRoot(), `${namespace}.json`);
}

function encode(vector: readonly number[]): string {
  return Buffer.from(new Float32Array(vector).buffer).toString('base64');
}

function decode(encoded: string): number[] {
  const bytes = Buffer.from(encoded, 'base64');
  return Array.from(
    new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4),
  );
}

function dot(a: readonly number[], b: readonly number[]): number {
  const length = Math.min(a.length, b.length);
  let total = 0;
  for (let index = 0; index < length; index++) {
    total += a[index] * b[index];
  }
  return total;
}

/**
 * The identity of a budget's index.
 *
 * The caller part is the authenticated session's user, never a client-supplied
 * id: one user must not be able to read or poison another's index by guessing a
 * budget key. The digest keeps the path filesystem-safe.
 */
function namespaceOf(userId: string, budgetKey: string): string {
  return createHash('sha256')
    .update(`${userId}\u0000${budgetKey}`)
    .digest('hex')
    .slice(0, 32);
}

function toItem(item: StoredItem): IndexedItem {
  return {
    id: item.id,
    vector: decode(item.v),
    category: item.c,
    contentHash: item.h,
    budgetKey: item.b,
    embeddingModel: item.m,
    embeddingVersion: item.e,
    seq: item.s,
  };
}

class Index {
  private items = new Map<string, StoredItem>();
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(readonly namespace: string) {
    try {
      const parsed = JSON.parse(
        readFileSync(pathOf(namespace), 'utf8'),
      ) as Document;
      for (const item of parsed.items ?? []) {
        if (item && typeof item.id === 'string') {
          this.items.set(item.id, item);
        }
      }
    } catch {
      // No index yet, or an unreadable one: start empty rather than failing the
      // request that asked.
    }
  }

  get count(): number {
    return this.items.size;
  }

  get(id: string): IndexedItem | undefined {
    const item = this.items.get(id);
    return item ? toItem(item) : undefined;
  }

  /**
   * How many vectors came from a different prompt version or embedding model.
   *
   * Those can never be returned by a query — every filter carries the current
   * version — so they are the index's junk, and the number a client rebuilds on.
   */
  staleCount(current: IndexStateRequest): number {
    if (!current.embeddingVersion && !current.embeddingModel) {
      return 0;
    }
    let stale = 0;
    for (const item of this.items.values()) {
      if (
        (current.embeddingVersion && item.e !== current.embeddingVersion) ||
        (current.embeddingModel && item.m !== current.embeddingModel)
      ) {
        stale++;
      }
    }
    return stale;
  }

  /**
   * Forget everything, without writing the emptied document back.
   *
   * Used when the file itself is going away: a pending flush of a dropped index
   * would otherwise resurrect it.
   */
  discard(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.dirty = false;
    this.items.clear();
  }

  /** Store a vector; false when nothing was written because it had not changed. */
  upsert(item: IndexedItem): boolean {
    const previous = this.items.get(item.id);
    const changed =
      !previous ||
      previous.h !== item.contentHash ||
      previous.c !== item.category ||
      previous.m !== item.embeddingModel ||
      previous.e !== item.embeddingVersion;

    this.items.set(item.id, {
      id: item.id,
      c: item.category,
      h: item.contentHash,
      b: item.budgetKey,
      m: item.embeddingModel,
      e: item.embeddingVersion,
      v: encode(item.vector),
      s: previous?.s ?? ++clock,
    });

    if (changed) {
      this.touch();
    }
    return changed;
  }

  remove(id: string): boolean {
    const existed = this.items.delete(id);
    if (existed) {
      this.touch();
    }
    return existed;
  }

  /**
   * Closest stored vectors per filter.
   *
   * Similarities are computed once per call and then partitioned: the engine asks
   * for the neighbourhood of the same vector once per category, and rescanning a
   * budget's whole history per category would make retrieval cost grow with the
   * size of its chart of accounts.
   */
  search(
    vector: readonly number[],
    filters: readonly IndexFilterFields[],
    topK: number,
  ): IndexMatch[][] {
    const grouped = new Map<number, IndexMatch[]>();
    filters.forEach((_filter, index) => grouped.set(index, []));

    const targetNorm = Math.sqrt(dot(vector, vector)) || 1;
    for (const stored of this.items.values()) {
      const item = toItem(stored);
      for (let index = 0; index < filters.length; index++) {
        if (!matches(item, filters[index])) {
          continue;
        }
        const denominator =
          targetNorm * (Math.sqrt(dot(item.vector, item.vector)) || 1);
        grouped
          .get(index)!
          .push({ item, score: dot(vector, item.vector) / (denominator || 1) });
      }
    }

    return filters.map((_filter, index) => {
      const matches = grouped.get(index)!.sort((a, b) => b.score - a.score);
      return matches.slice(0, topK);
    });
  }

  private touch(): void {
    this.dirty = true;
    if (this.timer) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, FLUSH_DELAY_MS);
    this.timer.unref?.();
  }

  /** Persist in one atomic write, so a crash cannot half-write an index. */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.dirty) {
      return;
    }
    this.prune();

    const path = pathOf(this.namespace);
    mkdirSync(dirname(path), { recursive: true });
    const document: Document = { version: 1, items: [...this.items.values()] };
    writeFileSync(`${path}.tmp`, JSON.stringify(document));
    renameSync(`${path}.tmp`, path);
    this.dirty = false;
  }

  private prune(): void {
    if (this.items.size <= MAX_ITEMS_PER_INDEX) {
      return;
    }
    const sorted = [...this.items.values()].sort((a, b) => a.s - b.s);
    for (const item of sorted.slice(0, this.items.size - MAX_ITEMS_PER_INDEX)) {
      this.items.delete(item.id);
    }
  }
}

function matches(item: IndexedItem, filter: IndexFilterFields): boolean {
  return (
    (filter.budgetKey === undefined || item.budgetKey === filter.budgetKey) &&
    (filter.category === undefined || item.category === filter.category) &&
    (filter.embeddingModel === undefined ||
      item.embeddingModel === filter.embeddingModel) &&
    (filter.embeddingVersion === undefined ||
      item.embeddingVersion === filter.embeddingVersion)
  );
}

function openIndex(namespace: string): Index {
  const cached = open.get(namespace);
  if (cached) {
    // Refresh the LRU position rather than re-reading the document.
    open.delete(namespace);
    open.set(namespace, cached);
    return cached;
  }

  const index = new Index(namespace);
  open.set(namespace, index);
  while (open.size > MAX_OPEN_INDEXES) {
    const oldest = open.keys().next();
    if (oldest.done) {
      break;
    }
    open.get(oldest.value)?.flush();
    open.delete(oldest.value);
  }
  return index;
}

/**
 * Interpret the metadata filter the engine builds.
 *
 * `embedding.ts` filters with `{ $and: [{ field: { $eq: value } }, …] }` — the
 * shape a Vectra index on a desktop host is given. Anything else is refused rather
 * than guessed at, so a filter this store cannot answer exactly can never silently
 * widen what a retrieval returns.
 */
function readFilter(filter: unknown): IndexFilterFields {
  const fields: IndexFilterFields = {};

  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      return;
    }
    for (const [key, value] of Object.entries(
      node as Record<string, unknown>,
    )) {
      if (key === '$and') {
        for (const clause of Array.isArray(value) ? value : []) {
          walk(clause);
        }
        continue;
      }
      if (key === '$or' || key === '$not') {
        throw new Error(`Unsupported embedding index filter: ${key}`);
      }
      if (typeof value === 'string') {
        assign(fields, key, value);
        continue;
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const inner = value as Record<string, unknown>;
        const operators = Object.keys(inner);
        if (operators.length !== 1 || operators[0] !== '$eq') {
          throw new Error(
            `Unsupported embedding index filter: ${key} ${operators.join(',')}`,
          );
        }
        if (typeof inner.$eq !== 'string') {
          throw new Error(`Unsupported embedding index filter value: ${key}`);
        }
        assign(fields, key, inner.$eq);
        continue;
      }
      throw new Error(`Unsupported embedding index filter: ${key}`);
    }
  };

  walk(filter);
  return fields;
}

function assign(fields: IndexFilterFields, key: string, value: string): void {
  if (key === 'budgetKey') {
    fields.budgetKey = value;
  } else if (key === 'category') {
    fields.category = value;
  } else if (key === 'embeddingModel') {
    fields.embeddingModel = value;
  } else if (key === 'embeddingVersion') {
    fields.embeddingVersion = value;
  } else {
    throw new Error(`Unsupported embedding index filter field: ${key}`);
  }
}

function isVector(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_VECTOR_DIMENSIONS &&
    value.every(item => typeof item === 'number' && Number.isFinite(item))
  );
}

/** Store vectors for a budget; unchanged items are not rewritten. */
function upsert(
  namespace: string,
  items: readonly IndexItemInput[],
): { stored: number; unchanged: number } {
  const index = openIndex(namespace);
  let stored = 0;
  let unchanged = 0;

  for (const item of items) {
    if (
      !item ||
      typeof item.id !== 'string' ||
      item.id === '' ||
      !isVector(item.vector)
    ) {
      continue;
    }
    if (index.upsert({ ...item, seq: 0 })) {
      stored++;
    } else {
      unchanged++;
    }
  }

  return { stored, unchanged };
}

function remove(namespace: string, ids: readonly string[]): number {
  const index = openIndex(namespace);
  let removed = 0;
  for (const id of ids) {
    if (typeof id === 'string' && index.remove(id)) {
      removed++;
    }
  }
  return removed;
}

function search(
  namespace: string,
  vector: number[],
  filters: readonly IndexFilterFields[],
  topK: number,
): IndexMatch[][] {
  return openIndex(namespace).search(vector, filters, topK);
}

function state(namespace: string, current: IndexStateRequest = {}): IndexState {
  const index = openIndex(namespace);
  return {
    count: index.count,
    stale: index.staleCount(current),
    ...current,
  };
}

/**
 * Throw away everything a budget's index held.
 *
 * What is stored is derived data — vectors plus the labels they were embedded
 * with, never transaction contents — and a client that changed what it embeds has
 * no way to repair the old ones, so it drops them and re-embeds from the budget.
 * Returns how many vectors went.
 */
function clear(namespace: string): number {
  const index = openIndex(namespace);
  const removed = index.count;

  index.discard();
  open.delete(namespace);

  const path = pathOf(namespace);
  if (existsSync(path)) {
    rmSync(path, { force: true });
  }

  return removed;
}

/** Write every open index; tests and shutdown use this. */
function flushAll(): void {
  for (const index of open.values()) {
    index.flush();
  }
}

/** Forget the in-memory indexes. Anything unsaved is written first. */
function resetIndexes(): void {
  flushAll();
  open.clear();
}

export {
  INDEX_DIRNAME,
  clear,
  flushAll,
  namespaceOf,
  readFilter,
  remove,
  resetIndexes,
  search,
  state,
  upsert,
};
