import { createHash } from 'node:crypto';

import type { CategorizationTransaction } from '#server/transactions/categorization-plugins';

/**
 * The text an embedding is computed from, and the fingerprint of that text.
 *
 * Both live here because they are needed by more than one kind of host: the
 * stack that embeds a transaction, the server that stores vectors for a budget it
 * cannot read, and a client that must tell whether a transaction it already sent
 * has changed. Keeping the serialization in one place is what makes vectors from
 * different runs comparable.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function removeCategories(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(removeCategories);
  }
  if (!isRecord(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.keys(value)
      .filter(key => key !== 'category')
      .sort()
      .map(key => [key, removeCategories(value[key])]),
  );
}

/**
 * Serializes every transaction field except category into a deterministic
 * representation suitable for embedding and content-hash comparison.
 */
export function serializeTransactionForEmbedding(
  transaction: CategorizationTransaction,
): string {
  return JSON.stringify(removeCategories(transaction));
}

export function getTransactionEmbeddingContentHash(
  transaction: CategorizationTransaction,
): string {
  return createHash('sha256')
    .update(serializeTransactionForEmbedding(transaction))
    .digest('hex');
}

export function isCategorizationTransaction(
  value: unknown,
): value is CategorizationTransaction {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.account === 'string' &&
    typeof value.date === 'string' &&
    typeof value.amount === 'number'
  );
}

/** The inverse of {@link serializeTransactionForEmbedding}, for stored copies. */
export function deserializeTransaction(
  value: string,
): CategorizationTransaction | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return isCategorizationTransaction(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
