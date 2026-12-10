import express from 'express';
import type { Request, Response } from 'express';

import {
  requestLoggerMiddleware,
  validateSessionMiddleware,
} from '#util/middlewares';

import {
  clear,
  namespaceOf,
  readFilter,
  remove,
  search,
  state,
  upsert,
} from './embedding-index';
import {
  chatCompletion,
  embed,
  hasApiKey,
  OpenRouterError,
} from './openrouter';
import {
  createRelayLimiter,
  errorResponse,
  statusOf,
  validateChatRequest,
  validateEmbeddingRequest,
} from './validation';

/**
 * The categorization endpoints a browser budget calls.
 *
 * Session-authenticated like every other endpoint, and scoped to the signed-in
 * user: a request can only ever reach the embedding index of a budget that user
 * names, and can only make the model calls the categorization stack makes.
 */

const app = express();

app.use(express.json({ limit: '8mb' }));
app.use(requestLoggerMiddleware);
app.use(validateSessionMiddleware);
app.use(createRelayLimiter());

function userIdOf(res: Response): string {
  const session = res.locals as { user_id?: unknown };
  return typeof session.user_id === 'string' ? session.user_id : '';
}

function namespaceOfRequest(req: Request, res: Response): string | null {
  const budgetKey = (req.body as { budgetKey?: unknown })?.budgetKey;
  if (
    typeof budgetKey !== 'string' ||
    budgetKey.length === 0 ||
    budgetKey.length > 200
  ) {
    return null;
  }
  return namespaceOf(userIdOf(res), budgetKey);
}

/**
 * What the settings page asks before it offers the feature.
 *
 * Only two facts are returned: whether this server can categorize, and whether it
 * has an OpenRouter key. The key itself never leaves the process that reads it.
 */
app.post('/status', (_req, res) => {
  // Two different answers, because the settings page has to explain two
  // different problems: `supported` says this server has the endpoints at all,
  // `hasApiKey` says whether one is configured to spend. A budget on a server
  // with no key is not "running entirely in the browser" — it just has nothing
  // to call. The key itself is never included.
  res.send({
    status: 'ok',
    data: { supported: true, hasApiKey: hasApiKey() },
  });
});

app.post('/chat', async (req, res) => {
  const validated = validateChatRequest(req.body);
  if (typeof validated === 'string') {
    res.status(400).send({ status: 'error', reason: validated });
    return;
  }
  if (!hasApiKey()) {
    res
      .status(503)
      .send({ status: 'error', reason: 'openrouter-not-configured' });
    return;
  }

  try {
    res.send({ status: 'ok', data: await chatCompletion(validated.request) });
  } catch (error) {
    respond(res, error);
  }
});

app.post('/embeddings', async (req, res) => {
  const validated = validateEmbeddingRequest(req.body);
  if (typeof validated === 'string') {
    res.status(400).send({ status: 'error', reason: validated });
    return;
  }
  if (!hasApiKey()) {
    res
      .status(503)
      .send({ status: 'error', reason: 'openrouter-not-configured' });
    return;
  }

  try {
    res.send({ status: 'ok', data: await embed(validated.request) });
  } catch (error) {
    respond(res, error);
  }
});

/**
 * Remember vectors for a budget.
 *
 * A transaction whose content hash is already on file is not rewritten, so a client
 * that re-sends what it sent before costs nothing. The transaction contents are
 * dropped: only the vector, its label and the fields a retrieval filters on are
 * kept.
 */
app.post('/index/upsert', (req, res) => {
  const namespace = namespaceOfRequest(req, res);
  if (!namespace) {
    res.status(400).send({ status: 'error', reason: 'invalid-budget-key' });
    return;
  }

  const items = (req.body as { items?: unknown })?.items;
  if (!Array.isArray(items)) {
    res.status(400).send({ status: 'error', reason: 'invalid-items' });
    return;
  }

  const result = upsert(
    namespace,
    items.map(item => {
      const source = (item ?? {}) as Record<string, unknown>;
      return {
        id: String(source.id ?? ''),
        vector: Array.isArray(source.vector) ? (source.vector as number[]) : [],
        category: typeof source.category === 'string' ? source.category : '',
        contentHash:
          typeof source.contentHash === 'string' ? source.contentHash : '',
        budgetKey: typeof source.budgetKey === 'string' ? source.budgetKey : '',
        embeddingModel:
          typeof source.embeddingModel === 'string'
            ? source.embeddingModel
            : '',
        embeddingVersion:
          typeof source.embeddingVersion === 'string'
            ? source.embeddingVersion
            : '',
      };
    }),
  );

  res.send({ status: 'ok', data: result });
});

app.post('/index/remove', (req, res) => {
  const namespace = namespaceOfRequest(req, res);
  const ids = (req.body as { ids?: unknown })?.ids;
  if (!namespace) {
    res.status(400).send({ status: 'error', reason: 'invalid-budget-key' });
    return;
  }
  if (!Array.isArray(ids)) {
    res.status(400).send({ status: 'error', reason: 'invalid-ids' });
    return;
  }

  res.send({
    status: 'ok',
    data: {
      removed: remove(
        namespace,
        ids.filter(id => typeof id === 'string') as string[],
      ),
    },
  });
});

/**
 * Nearest stored vectors, one set per filter.
 *
 * The reply carries ids and scores plus the fields the engine filters on — never
 * transaction contents, which the asking client already has in its own budget.
 */
app.post('/index/query', (req, res) => {
  const namespace = namespaceOfRequest(req, res);
  if (!namespace) {
    res.status(400).send({ status: 'error', reason: 'invalid-budget-key' });
    return;
  }

  const body = req.body as {
    vector?: unknown;
    filters?: unknown;
    topK?: unknown;
  };
  if (!Array.isArray(body.vector) || !Array.isArray(body.filters)) {
    res.status(400).send({ status: 'error', reason: 'invalid-query' });
    return;
  }

  let filters;
  try {
    filters = body.filters.map(readFilter);
  } catch (error) {
    res.status(400).send({
      status: 'error',
      reason:
        error instanceof Error ? error.message.slice(0, 200) : 'invalid-filter',
    });
    return;
  }

  const topK =
    typeof body.topK === 'number' && Number.isInteger(body.topK)
      ? Math.min(Math.max(body.topK, 1), 100)
      : 6;

  const results = search(namespace, body.vector as number[], filters, topK);
  res.send({
    status: 'ok',
    data: {
      // What a match is: an id, the similarity that ranked it, and the fields the
      // engine filters on. Not the transaction — the client reads that from its
      // own budget.
      results: results.map(matches =>
        matches.map(match => ({
          id: match.item.id,
          score: match.score,
          metadata: {
            category: match.item.category,
            contentHash: match.item.contentHash,
            budgetKey: match.item.budgetKey,
            embeddingModel: match.item.embeddingModel,
            embeddingVersion: match.item.embeddingVersion,
          },
        })),
      ),
    },
  });
});

/**
 * How much a budget's index holds, and how much of it the client can still use.
 *
 * A client that says what it embeds with — model and prompt version — gets back how
 * many vectors came from anything else. Those are invisible to every query it can
 * make, so the count is how a client tells an index that is up to date from one a
 * change left behind.
 */
app.post('/index/state', (req, res) => {
  const namespace = namespaceOfRequest(req, res);
  if (!namespace) {
    res.status(400).send({ status: 'error', reason: 'invalid-budget-key' });
    return;
  }

  const body = req.body as {
    embeddingVersion?: unknown;
    embeddingModel?: unknown;
  };
  const current = {
    ...(typeof body.embeddingVersion === 'string' && body.embeddingVersion
      ? { embeddingVersion: body.embeddingVersion.slice(0, 100) }
      : {}),
    ...(typeof body.embeddingModel === 'string' && body.embeddingModel
      ? { embeddingModel: body.embeddingModel.slice(0, 200) }
      : {}),
  };

  res.send({ status: 'ok', data: state(namespace, current) });
});

/**
 * Drop everything a budget's index held.
 *
 * The index is derived data — vectors and the labels they were embedded with,
 * never transaction contents — and a client whose prompt or model changed cannot
 * repair old vectors, only replace them. This is the half of that it cannot do by
 * re-sending: the transactions a budget no longer labels have nothing left to
 * re-embed them from.
 */
app.post('/index/reset', (req, res) => {
  const namespace = namespaceOfRequest(req, res);
  if (!namespace) {
    res.status(400).send({ status: 'error', reason: 'invalid-budget-key' });
    return;
  }

  res.send({ status: 'ok', data: { removed: clear(namespace) } });
});

function respond(res: Response, error: unknown): void {
  if (error instanceof OpenRouterError) {
    console.log('Categorization request failed:', error.message);
  }
  res.status(statusOf(error)).send(errorResponse(error));
}

export { app as handlers };
