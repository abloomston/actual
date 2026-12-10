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

/**
 * Which fields of a transaction become its embedding, and what a problem with one
 * of them means.
 *
 * A transaction entity carries 21 fields, and a bank-imported one only four of
 * them say anything about the merchant. This is the shape `v_transactions`
 * returns — synthetic, but at the proportions a real imported record has, so the
 * numbers below are the ones a live embedding call shows:
 *
 * ```json
 * {"account":"00000000-0000-4000-8000-…","amount":2500,"cleared":false,
 *  "date":"2025-07-14","error":null,"id":"00000000-0000-4000-8000-…",
 *  "imported_id":"TRN-00000000-0000-4000-8000-…","imported_payee":"Test Merchant One",
 *  "is_child":false,"is_parent":false,"notes":"TEST MERCHANT ONE #00001",
 *  "parent_id":null,"payee":"00000000-0000-4000-8000-…",
 *  "raw_synced_data":"{\"booked\":false,\"sortOrder\":1752493400,\"date\":…}",
 *  "reconciled":false,"schedule":null,"sort_order":1752493400000,
 *  "starting_balance_flag":false,"tombstone":false,"transfer_id":null}
 * ```
 *
 * Nearly half of that is `raw_synced_data`, a JSON blob re-stating the date, payee,
 * notes and amount the entity already has. The identifiers (`account`, `payee`,
 * `id`, `imported_id`, `schedule`, `transfer_id`, `parent_id`) are opaque UUIDs:
 * they cannot be reasoned about, but they are stable, so an embedding model
 * happily keys on "same UUID, same merchant" — which rewards a transaction for
 * resembling itself and says nothing about a merchant a model has never seen.
 * The sync and UI flags (`cleared`, `reconciled`, `tombstone`,
 * `starting_balance_flag`, `is_parent`, `is_child`, `sort_order`, `error`) change
 * as the user clicks around the ledger and would move a vector for no reason
 * except that a transaction was marked cleared.
 *
 * What is left is what the judge decides from, and what an example should be
 * similar to: the merchant text (`imported_payee`, `notes`), the amount and the
 * date. For a record of that shape the embedding input goes from 970 characters
 * to 84.
 *
 * An allowlist rather than a denylist, for the same reason `llm-judge.ts` uses
 * one: a denylist lets every column later added to `transactions` join the
 * embedding silently, which grows an outgoing request nobody chose and changes
 * the vectors a budget is retrieving against.
 *
 * Each field is declared required or optional. A required field that is missing,
 * null, empty or of the wrong type throws instead of being dropped — that error
 * is the tripwire for a structural change (a rename, a removed column) which
 * would otherwise degrade retrieval quietly and come back as worse categories.
 * For an optional field, absent, `null` and `''` all mean "no merchant text" to
 * the model, so they serialize the same way: to nothing.
 *
 * The keys are written in the order declared below, never in the order the row
 * happened to have them, because this string is also the content hash a stored
 * vector is considered current by. Two transactions with the same content must
 * hash the same whether they came from the budget's SQL view or from a client
 * that built the object by hand.
 *
 * This is deliberately separate from the judge's transaction shape: the two are
 * allowed to disagree about what matters, and coupling them would let a change
 * to one quietly rewrite the other's inputs. Both, however, must be reviewed
 * together, and a change here is a change to every vector in every budget — so
 * it carries `EMBEDDING_VERSION` with it.
 */
type EmbeddingFieldType = 'number' | 'string';

type EmbeddingField = {
  readonly required: boolean;
  readonly type: EmbeddingFieldType;
};

/** Keys of `T` are the only ones a shape may name, so a typo fails typecheck. */
type EmbeddingShapeFor<T> = {
  readonly [K in keyof T]?: EmbeddingField;
};

const transactionShape = {
  amount: { required: true, type: 'number' },
  date: { required: true, type: 'string' },
  imported_payee: { required: false, type: 'string' },
  notes: { required: false, type: 'string' },
} satisfies EmbeddingShapeFor<CategorizationTransaction>;

/** `''` and a blank-only string carry no more information than no string at all. */
function isBlank(value: unknown): boolean {
  return typeof value === 'string' && value.trim() === '';
}

/**
 * The shape, as entries, in the order they are declared — which is the order they
 * are written in.
 */
const embeddingFields = Object.entries(transactionShape) as [
  keyof CategorizationTransaction,
  EmbeddingField,
][];

function checkFieldType(
  path: string,
  value: unknown,
  type: EmbeddingFieldType,
) {
  if (type === 'string') {
    if (typeof value !== 'string') {
      throw new Error(`Transaction embedding field "${path}" must be a string`);
    }
    return;
  }
  // NaN or Infinity would survive as `null` in the serialized JSON, which is the
  // silent degradation a required field exists to prevent.
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(
      `Transaction embedding field "${path}" must be a finite number`,
    );
  }
}

/**
 * Serializes the fields a transaction is embedded from into a deterministic
 * representation, also used as the fingerprint of its content.
 *
 * Throws when a required field is missing or malformed: an embedding computed from
 * a transaction nobody can describe is worse than no embedding, and the error
 * says why.
 */
export function serializeTransactionForEmbedding(
  transaction: CategorizationTransaction,
): string {
  if (!isRecord(transaction)) {
    throw new Error('Transaction embedding input must be an object');
  }

  const embedded: Record<string, string | number> = {};

  for (const [key, field] of embeddingFields) {
    const value = transaction[key];

    if (value === undefined || value === null || isBlank(value)) {
      if (field.required) {
        throw new Error(
          `Transaction embedding field "${key}" is required but ${
            value === null
              ? 'is null'
              : value === ''
                ? 'is empty'
                : 'is missing'
          }`,
        );
      }
      continue;
    }

    checkFieldType(String(key), value, field.type);
    embedded[String(key)] = value as string | number;
  }

  return JSON.stringify(embedded);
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
