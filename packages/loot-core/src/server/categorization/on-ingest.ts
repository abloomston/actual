import { logger } from '#platform/server/log';
import {
  ensureLlmCategorizationPlugin,
  getLlmCategorizationSettings,
  isLlmCategorizationSupported,
} from '#server/categorization/provider';
import * as db from '#server/db';
import type { DbAccount } from '#server/db';
import { batchUpdateTransactions } from '#server/transactions';
import { runCategorizationPlugins } from '#server/transactions/categorization-plugins';
import type {
  CategorizationCandidate,
  CategorizationTransaction,
} from '#server/transactions/categorization-plugins';
import type { TransactionEntity } from '#types/models';

import type { LlmCategorizationSettings } from './settings';

/**
 * Auto-categorization of transactions as they are ingested: bank sync, file
 * import, and API inserts all end up here. It is the only automatic pass —
 * `runRules` applies rules and nothing else, because it also runs on previews
 * and on transactions that will not be written.
 *
 * The hook runs *after* the transactions have been written, as its own batch
 * update. An ingest therefore never waits on the correctness of a model call
 * and never fails because of one: a transaction is either left exactly as it
 * was written or written again with a category, so nothing is half-applied.
 */

/** Model calls are network-bound, so a few run at a time. */
const MAX_CATEGORIZATION_CONCURRENCY = 5;

export type IngestedCategorizationStatus =
  | 'categorized'
  | 'no-suggestion'
  | 'skipped'
  | 'error';

export type IngestedCategorizationResult = {
  transactionId: string;
  status: IngestedCategorizationStatus;
  /** The category before categorization ran. */
  previousCategory: string | null;
  /** The category now; unchanged unless the status is `categorized`. */
  category: string | null;
  confidence?: number;
  reason?: string;
};

type Prediction =
  | { kind: 'result'; result: IngestedCategorizationResult }
  | {
      kind: 'candidate';
      transactionId: string;
      previousCategory: string | null;
      candidate: CategorizationCandidate;
    };

function resultFor(
  transaction: TransactionEntity,
  status: IngestedCategorizationStatus,
  extra?: { confidence?: number; reason?: string },
): Prediction {
  const category = transaction.category ?? null;
  const result: IngestedCategorizationResult = {
    transactionId: transaction.id,
    status,
    previousCategory: category,
    category,
    ...(extra?.confidence !== undefined
      ? { confidence: extra.confidence }
      : {}),
    ...(extra?.reason !== undefined ? { reason: extra.reason } : {}),
  };
  return { kind: 'result', result };
}

/**
 * Mirrors the eligibility rules of the MCP categorization tools: split parents
 * are categorized through their children, transfers are typed by the transfer
 * engine, and off-budget accounts have no categories at all.
 */
export function getIneligibleTransactionReason(
  transaction: CategorizationTransaction,
  accountsById: ReadonlyMap<string, DbAccount>,
): string | null {
  if (transaction.is_parent) {
    return 'Split parent transactions cannot be categorized';
  }
  if (transaction.transfer_id != null) {
    return 'Transfer transactions cannot be categorized';
  }
  const account = accountsById.get(transaction.account);
  if (!account) {
    return 'The transaction account could not be found';
  }
  if (account.offbudget) {
    return 'Transactions in off-budget accounts cannot be categorized';
  }
  return null;
}

/**
 * The automatic pass only ever fills in a category nobody chose. Categorizing
 * on demand (the MCP tools, or the user asking for it) may overwrite an
 * existing category; an ingest must not silently change the user's work.
 */
export function getIngestSkipReason(
  transaction: CategorizationTransaction,
  accountsById: ReadonlyMap<string, DbAccount>,
): string | null {
  const ineligibleReason = getIneligibleTransactionReason(
    transaction,
    accountsById,
  );
  if (ineligibleReason) {
    return ineligibleReason;
  }
  if (transaction.category != null && transaction.category !== '') {
    return 'The transaction is already categorized';
  }
  return null;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  callback: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) {
        return;
      }
      results[index] = await callback(items[index]);
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

/** Chunked so a large import cannot outgrow SQLite's parameter limit. */
const TRANSACTION_READ_CHUNK = 500;

async function getTransactionsByIds(
  ids: readonly string[],
): Promise<TransactionEntity[]> {
  const unique = [...new Set(ids)];
  const transactions: TransactionEntity[] = [];

  for (let i = 0; i < unique.length; i += TRANSACTION_READ_CHUNK) {
    const chunk = unique.slice(i, i + TRANSACTION_READ_CHUNK);
    const placeholders = chunk.map(() => '?').join(', ');
    transactions.push(
      ...(await db.selectWithSchema(
        'transactions',
        `SELECT * FROM v_transactions WHERE id IN (${placeholders})`,
        chunk,
      )),
    );
  }

  return transactions;
}

/**
 * Categorize the given transactions if the feature is on, and save the
 * predictions. Never throws: the returned list is empty when categorization
 * did not run at all.
 */
export async function autoCategorizeIngestedTransactions(
  transactionIds: readonly string[],
): Promise<IngestedCategorizationResult[]> {
  const ids = [...new Set(transactionIds)];
  if (ids.length === 0) {
    return [];
  }

  let settings: LlmCategorizationSettings;
  try {
    settings = await getLlmCategorizationSettings();
  } catch (error) {
    logger.warn('[categorization] could not read the LLM settings', error);
    return [];
  }

  if (!isLlmCategorizationSupported() || !settings.enabled) {
    return [];
  }
  if (!settings.autoCategorizeOnIngest) {
    logger.debug('[categorization] ingest categorization is disabled');
    return [];
  }

  try {
    if (!(await ensureLlmCategorizationPlugin())) {
      return [];
    }

    const [transactions, accounts] = await Promise.all([
      getTransactionsByIds(ids),
      db.getAccounts(),
    ]);
    const accountsById = new Map<string, DbAccount>(
      accounts.map(account => [account.id, account]),
    );

    const skipped: IngestedCategorizationResult[] = [];
    const eligible: TransactionEntity[] = [];
    for (const transaction of transactions) {
      const reason = getIngestSkipReason(transaction, accountsById);
      if (reason) {
        skipped.push({
          transactionId: transaction.id,
          status: 'skipped',
          previousCategory: transaction.category ?? null,
          category: transaction.category ?? null,
          reason,
        });
      } else {
        eligible.push(transaction);
      }
    }

    const predictions = await mapWithConcurrency(
      eligible,
      MAX_CATEGORIZATION_CONCURRENCY,
      async (transaction): Promise<Prediction> => {
        try {
          const candidate = await runCategorizationPlugins(transaction);
          if (!candidate || candidate.category == null) {
            return resultFor(transaction, 'no-suggestion');
          }
          if (candidate.confidence < settings.minConfidence) {
            return resultFor(transaction, 'skipped', {
              confidence: candidate.confidence,
              reason: `Confidence ${candidate.confidence} is below the minimum of ${settings.minConfidence}`,
            });
          }
          return {
            kind: 'candidate',
            transactionId: transaction.id,
            previousCategory: transaction.category ?? null,
            candidate,
          };
        } catch (error) {
          return resultFor(transaction, 'error', {
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      },
    );

    const candidates = predictions.filter(
      (prediction): prediction is Extract<Prediction, { kind: 'candidate' }> =>
        prediction.kind === 'candidate',
    );

    if (candidates.length > 0) {
      // A separate batch update: the ingest itself is already committed.
      // `learnCategories` stays off so a model guess cannot mint payee rules,
      // and transfers are left alone because only a category changes.
      await batchUpdateTransactions({
        updated: candidates.map(prediction => ({
          id: prediction.transactionId,
          category: prediction.candidate.category,
        })),
        learnCategories: false,
        runTransfers: false,
        detectOrphanPayees: false,
      });
    }

    const results: IngestedCategorizationResult[] = [...skipped];
    for (const prediction of predictions) {
      if (prediction.kind === 'candidate') {
        results.push({
          transactionId: prediction.transactionId,
          status: 'categorized',
          previousCategory: prediction.previousCategory,
          category: prediction.candidate.category,
          confidence: prediction.candidate.confidence,
        });
      } else {
        results.push(prediction.result);
      }
    }

    for (const result of results) {
      logger.info('[categorization] ingest', {
        transactionId: result.transactionId,
        status: result.status,
        category: result.category,
        confidence: result.confidence ?? null,
      });
    }

    return results;
  } catch (error) {
    // Categorization is best effort: never let it break a sync or an import.
    logger.warn('[categorization] auto-categorization failed', error);
    return [];
  }
}
