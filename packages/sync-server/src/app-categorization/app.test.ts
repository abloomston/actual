import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { handlers } from './app';
import { flushAll, resetIndexes } from './embedding-index';
import { resetEmbeddingLimiter } from './openrouter';

// The session these routes see is whatever user a test puts here. The embedding
// index is keyed on it, so this is how the tests check the isolation the
// endpoints promise: two users naming the same budget never share vectors.
const session = vi.hoisted(() => ({ user_id: 'user-1' }));

vi.mock('#util/middlewares', () => ({
  requestLoggerMiddleware: (_req: unknown, _res: unknown, next: () => void) =>
    next(),
  validateSessionMiddleware: (
    _req: unknown,
    res: { locals: Record<string, unknown> },
    next: () => void,
  ) => {
    res.locals = { ...session };
    next();
  },
}));

// Only the data directory is redirected, into a temp dir per test; everything
// else stays the server's own configuration.
let dataDir = '';
vi.mock('#load-config', async importOriginal => {
  const { config } = (await importOriginal()) as {
    config: { get: (key: string) => string };
  };
  return {
    config: {
      get: (key: string) => (key === 'dataDir' ? dataDir : config.get(key)),
    },
  };
});

const send = vi.hoisted(() => ({
  chat: vi.fn(),
  embeddings: vi.fn(),
}));

vi.mock('@openrouter/sdk', () => ({
  OpenRouter: class {
    readonly chat = { send: send.chat };
    readonly embeddings = { generate: send.embeddings };
  },
}));

const app = express();
app.use('/', handlers);

const API_KEY = 'sk-or-v1-abc123def456';

const item = (overrides = {}) => ({
  id: 'tx-1',
  vector: [1, 0, 0],
  category: 'groceries',
  contentHash: 'hash-1',
  embeddingModel: 'openai/text-embedding-3-small',
  embeddingVersion: '2',
  budgetKey: 'budget-1',
  ...overrides,
});

function indexFilter(fields: Record<string, string>) {
  return {
    $and: Object.entries(fields).map(([key, value]) => ({
      [key]: { $eq: value },
    })),
  };
}

function indexFiles(): string[] {
  const root = join(dataDir, '.actual-categorization-embeddings');
  if (!existsSync(root)) {
    return [];
  }
  return readdirSync(root)
    .filter(name => name.endsWith('.json'))
    .map(name => join(root, name));
}

describe('categorization endpoints', () => {
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'actual-categorization-'));
    process.env.ACTUAL__OPENROUTER_API_KEY = API_KEY;
    session.user_id = 'user-1';
    // The shared limiter is process state, like the index and the client: one
    // test's cooldown or remembered vector must not answer the next one's call.
    resetEmbeddingLimiter();
    send.chat.mockReset();
    send.embeddings.mockReset();
    send.chat.mockResolvedValue({
      choices: [{ message: { content: '{"category":"groceries"}' } }],
    });
    send.embeddings.mockResolvedValue({
      data: [{ embedding: [1, 0, 0] }],
      model: 'openai/text-embedding-3-small',
    });
  });

  afterEach(() => {
    resetIndexes();
    delete process.env.ACTUAL__OPENROUTER_API_KEY;
    rmSync(dataDir, { recursive: true, force: true });
  });

  describe('/status', () => {
    it('reports a configured key without revealing it', async () => {
      const res = await request(app).post('/status').send({});

      expect(res.body).toEqual({
        status: 'ok',
        data: { supported: true, hasApiKey: true },
      });
      expect(JSON.stringify(res.body)).not.toContain(API_KEY);
    });

    it('says it has no key when the environment has none', async () => {
      delete process.env.ACTUAL__OPENROUTER_API_KEY;

      const res = await request(app).post('/status').send({});

      expect(res.body).toEqual({
        status: 'ok',
        data: { supported: true, hasApiKey: false },
      });
    });
  });

  describe('/chat', () => {
    const chatBody = {
      request: {
        model: 'google/gemini-3.5-flash-lite',
        messages: [{ role: 'user', content: 'hello' }],
        maxTokens: 2000,
      },
    };

    it('always asks OpenRouter for a zero-data-retention, non-streaming call', async () => {
      await request(app)
        .post('/chat')
        .send({
          request: {
            ...chatBody.request,
            provider: { zdr: false },
            stream: true,
          },
        });

      expect(send.chat).toHaveBeenCalledWith({
        chatRequest: expect.objectContaining({
          model: 'google/gemini-3.5-flash-lite',
          provider: { zdr: true },
          stream: false,
        }),
      });
    });

    it('drops request fields the categorization stack never sends', async () => {
      await request(app)
        .post('/chat')
        .send({
          request: {
            ...chatBody.request,
            models: ['gpt-4'],
            route: 'fallback',
            plugins: [{ id: 'order' }],
            url: 'https://example.com',
          },
        });

      const sent = send.chat.mock.calls[0][0].chatRequest;
      expect(sent).not.toHaveProperty('models');
      expect(sent).not.toHaveProperty('route');
      expect(sent).not.toHaveProperty('plugins');
      expect(sent).not.toHaveProperty('url');
    });

    it('returns the reply in the shape the transports expect', async () => {
      const res = await request(app).post('/chat').send(chatBody);

      expect(res.body.data).toEqual({
        choices: [
          { message: { content: '{"category":"groceries"}', reasoning: null } },
        ],
      });
    });

    it('refuses a request with no model or no messages', async () => {
      const noModel = await request(app)
        .post('/chat')
        .send({ request: { messages: [{ role: 'user', content: 'x' }] } });
      expect(noModel.status).toBe(400);

      const noMessages = await request(app)
        .post('/chat')
        .send({ request: { model: 'a/b' } });
      expect(noMessages.status).toBe(400);
    });

    it('does not repeat an upstream message that contains the key', async () => {
      send.chat.mockRejectedValue(
        new Error(`OpenRouter rejected the request for ${API_KEY}`),
      );

      const res = await request(app).post('/chat').send(chatBody);

      expect(res.status).toBe(502);
      expect(JSON.stringify(res.body)).not.toContain(API_KEY);
    });
  });

  describe('/embeddings', () => {
    it('pins zero data retention and returns the vector', async () => {
      const res = await request(app)
        .post('/embeddings')
        .send({
          request: {
            model: 'openai/text-embedding-3-small',
            input: 'groceries',
          },
        });

      expect(send.embeddings).toHaveBeenCalledWith({
        requestBody: {
          model: 'openai/text-embedding-3-small',
          input: 'groceries',
          provider: { zdr: true },
        },
      });
      expect(res.body.data.data[0].embedding).toEqual([1, 0, 0]);
    });

    it('refuses an empty input', async () => {
      const res = await request(app)
        .post('/embeddings')
        .send({ request: { model: 'a/b', input: '' } });

      expect(res.status).toBe(400);
      expect(send.embeddings).not.toHaveBeenCalled();
    });

    it('serves nothing when no key is configured', async () => {
      delete process.env.ACTUAL__OPENROUTER_API_KEY;

      const res = await request(app)
        .post('/embeddings')
        .send({ request: { model: 'a/b', input: 'x' } });

      expect(res.status).toBe(503);
      expect(send.embeddings).not.toHaveBeenCalled();
    });
  });

  /**
   * The provider behind the embedding model limits calls, and an index run asks
   * for one per transaction — twice, since the same text is embedded to retrieve
   * with and embedded again to be indexed. A rejection used to fail every one of
   * those calls in the same second.
   */
  describe('/embeddings against a rate limit', () => {
    const embeddingsBody = (input: string) => ({
      request: { model: 'openai/text-embedding-3-small', input },
    });

    const tooManyRequests = (retryAfter?: Record<string, string>) =>
      Object.assign(
        new Error(
          'HTTP 429: text-embedding-3-small, East US 2: Azure system memory utilization exceeds the call rate limit',
        ),
        {
          name: 'TooManyRequestsResponseError',
          statusCode: 429,
          headers: new Headers(retryAfter ?? {}),
        },
      );

    beforeEach(() => {
      // The waits are what the limiter's own tests measure; here a retry has to
      // happen inside the request this file is waiting on.
      resetEmbeddingLimiter({
        minIntervalMs: 0,
        maxAttempts: 2,
        budgetMs: 60_000,
        resultTtlMs: 0,
        sleep: () => Promise.resolve(),
      });
    });

    it('rides out a rejection instead of failing the transaction', async () => {
      const logged = vi
        .spyOn(console, 'log')
        .mockImplementation(() => undefined);
      send.embeddings
        .mockRejectedValueOnce(tooManyRequests())
        .mockResolvedValueOnce({ data: [{ embedding: [1, 0, 0] }] });

      const res = await request(app)
        .post('/embeddings')
        .send(embeddingsBody('groceries'));

      expect(res.status).toBe(200);
      expect(send.embeddings).toHaveBeenCalledTimes(2);
      expect(res.body.data.data[0].embedding).toEqual([1, 0, 0]);
      expect(JSON.stringify(res.body)).not.toContain('rate limit');
      expect(
        logged.mock.calls.map(args => String(args[0])).join('\n'),
      ).toContain('Categorization embeddings rate limited');
      logged.mockRestore();
    });

    it('hands the caller the Retry-After it could not wait out', async () => {
      const logged = vi
        .spyOn(console, 'log')
        .mockImplementation(() => undefined);
      send.embeddings.mockRejectedValue(
        tooManyRequests({ 'retry-after': '3' }),
      );

      const res = await request(app)
        .post('/embeddings')
        .send(embeddingsBody('hardware store'));

      expect(res.status).toBe(429);
      expect(res.headers['retry-after']).toBe('3');
      expect(res.body).toMatchObject({
        status: 'error',
        reason: 'openrouter-request-failed',
      });
      expect(send.embeddings).toHaveBeenCalledTimes(2);
      logged.mockRestore();
    });

    it('asks the provider once for a transaction it embeds twice', async () => {
      let calls = 0;
      resetEmbeddingLimiter({ resultTtlMs: 60_000, minIntervalMs: 0 });
      send.embeddings.mockImplementation(async () => {
        calls += 1;
        await new Promise(resolve => {
          setTimeout(resolve, 25);
        });
        return { data: [{ embedding: [calls, 0, 0] }] };
      });

      const asking = () =>
        request(app).post('/embeddings').send(embeddingsBody('corner store'));

      const [first, second] = await Promise.all([asking(), asking()]);

      expect(calls).toBe(1);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.body.data.data[0].embedding).toEqual([1, 0, 0]);

      // And the index half of the run, which arrives after the first call has
      // long finished, costs nothing either.
      const indexed = await request(app)
        .post('/embeddings')
        .send(embeddingsBody('corner store'));
      expect(calls).toBe(1);
      expect(indexed.body.data.data[0].embedding).toEqual([1, 0, 0]);
    });

    it('never reuses a vector across a different model or width', async () => {
      let calls = 0;
      resetEmbeddingLimiter({ resultTtlMs: 60_000, minIntervalMs: 0 });
      send.embeddings.mockImplementation(async () => {
        calls += 1;
        return { data: [{ embedding: [calls, 0, 0] }] };
      });

      const asking = (request_: Record<string, unknown>) =>
        request(app).post('/embeddings').send(request_);

      await asking(embeddingsBody('identical text'));
      await asking({
        request: {
          model: 'openai/text-embedding-3-large',
          input: 'identical text',
        },
      });
      await asking({
        request: {
          model: 'openai/text-embedding-3-small',
          input: 'identical text',
          dimensions: 256,
        },
      });

      // Reusing one vector across models would silently compare points from two
      // different spaces, which is worse than the call it saved.
      expect(calls).toBe(3);
      expect(
        send.embeddings.mock.calls.map(args => args[0].requestBody.model),
      ).toEqual([
        'openai/text-embedding-3-small',
        'openai/text-embedding-3-large',
        'openai/text-embedding-3-small',
      ]);
    });

    it('paces the calls of an index run instead of sending them at once', async () => {
      // A clock the waits advance, so the pace is observable in one request: the
      // moment a call reaches the provider is when its wait ended.
      let at = 0;
      const started: number[] = [];
      resetEmbeddingLimiter({
        minIntervalMs: 50,
        maxConcurrent: 4,
        budgetMs: 100_000,
        now: () => at,
        sleep: async (ms: number) => {
          at += ms;
        },
      });
      send.embeddings.mockImplementation(async () => {
        started.push(at);
        return { data: [{ embedding: [1, 0, 0] }] };
      });

      const asking = (input: string) =>
        request(app).post('/embeddings').send(embeddingsBody(input));
      const run = await Promise.all([
        asking('one'),
        asking('two'),
        asking('three'),
      ]);

      expect(run.map(res => res.status)).toEqual([200, 200, 200]);
      // Three transactions of one run, one interval apart rather than three
      // rejections inside the same second.
      expect(started.sort((a, b) => a - b)).toEqual([0, 50, 100]);
    });

    it('refuses a call it cannot make in time, rather than holding it open', async () => {
      const logged = vi
        .spyOn(console, 'log')
        .mockImplementation(() => undefined);
      // A pace slower than a request may wait: the first call fits, the next one
      // would have to sit on a connection for the whole interval.
      resetEmbeddingLimiter({ minIntervalMs: 600_000, budgetMs: 1000 });

      const served = await request(app)
        .post('/embeddings')
        .send(embeddingsBody('first'));
      expect(served.status).toBe(200);
      expect(served.headers['retry-after']).toBeUndefined();

      const refused = await request(app)
        .post('/embeddings')
        .send(embeddingsBody('second'));

      expect(refused.status).toBe(429);
      expect(refused.body).toMatchObject({
        status: 'error',
        reason: 'rate-limited',
      });
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(1);
      expect(send.embeddings).toHaveBeenCalledTimes(1);
      expect(
        logged.mock.calls.map(args => String(args[0])).join('\n'),
      ).toContain('Categorization request refused');
      logged.mockRestore();
    });
  });

  describe('the embedding index', () => {
    it('answers a query with the ids it was given, ranked', async () => {
      await request(app)
        .post('/index/upsert')
        .send({
          budgetKey: 'budget-1',
          items: [
            item(),
            item({ id: 'tx-2', vector: [0.9, 0.1, 0], contentHash: 'hash-2' }),
            item({ id: 'tx-3', vector: [0, 1, 0], contentHash: 'hash-3' }),
          ],
        });

      const res = await request(app)
        .post('/index/query')
        .send({
          budgetKey: 'budget-1',
          vector: [1, 0, 0],
          topK: 2,
          filters: [
            indexFilter({
              budgetKey: 'budget-1',
              category: 'groceries',
              embeddingModel: 'openai/text-embedding-3-small',
              embeddingVersion: '2',
            }),
          ],
        });

      const matches = res.body.data.results[0];
      expect(matches.map((match: { id: string }) => match.id)).toEqual([
        'tx-1',
        'tx-2',
      ]);
      expect(matches[0].score).toBeGreaterThan(matches[1].score);
    });

    it('never returns transaction contents', async () => {
      await request(app)
        .post('/index/upsert')
        .send({
          budgetKey: 'budget-1',
          items: [item({ transactionJson: '{"payee_name":"Whole Foods"}' })],
        });

      const res = await request(app)
        .post('/index/query')
        .send({
          budgetKey: 'budget-1',
          vector: [1, 0, 0],
          filters: [indexFilter({ category: 'groceries' })],
        });

      expect(JSON.stringify(res.body)).not.toContain('Whole Foods');
      expect(res.body.data.results[0][0].metadata).not.toHaveProperty(
        'transactionJson',
      );
    });

    it('separates budgets of the same user, and users of the same budget key', async () => {
      await request(app)
        .post('/index/upsert')
        .send({ budgetKey: 'budget-1', items: [item()] });

      const otherBudget = await request(app)
        .post('/index/query')
        .send({ budgetKey: 'budget-2', vector: [1, 0, 0], filters: [{}] });
      expect(otherBudget.body.data.results[0]).toEqual([]);

      session.user_id = 'user-2';
      const otherUser = await request(app)
        .post('/index/query')
        .send({ budgetKey: 'budget-1', vector: [1, 0, 0], filters: [{}] });
      expect(otherUser.body.data.results[0]).toEqual([]);
    });

    it('reports the same transaction as unchanged instead of storing it twice', async () => {
      const first = await request(app)
        .post('/index/upsert')
        .send({ budgetKey: 'budget-1', items: [item()] });
      expect(first.body.data).toEqual({ stored: 1, unchanged: 0 });

      const again = await request(app)
        .post('/index/upsert')
        .send({ budgetKey: 'budget-1', items: [item()] });
      expect(again.body.data).toEqual({ stored: 0, unchanged: 1 });

      const state = await request(app)
        .post('/index/state')
        .send({ budgetKey: 'budget-1' });
      expect(state.body.data).toEqual({ count: 1 });
    });

    it('drops transactions the budget deleted', async () => {
      await request(app)
        .post('/index/upsert')
        .send({ budgetKey: 'budget-1', items: [item()] });

      const removed = await request(app)
        .post('/index/remove')
        .send({ budgetKey: 'budget-1', ids: ['tx-1'] });
      expect(removed.body.data).toEqual({ removed: 1 });

      const state = await request(app)
        .post('/index/state')
        .send({ budgetKey: 'budget-1' });
      expect(state.body.data.count).toBe(0);
    });

    it('refuses a filter it cannot answer exactly', async () => {
      const res = await request(app)
        .post('/index/query')
        .send({
          budgetKey: 'budget-1',
          vector: [1, 0, 0],
          filters: [{ $or: [{ category: { $eq: 'groceries' } }] }],
        });

      expect(res.status).toBe(400);
    });

    it('persists the index under the data dir, as one document per budget', async () => {
      await request(app)
        .post('/index/upsert')
        .send({ budgetKey: 'budget-1', items: [item()] });
      flushAll();

      const files = indexFiles();
      expect(files).toHaveLength(1);
      const document = JSON.parse(readFileSync(files[0], 'utf8'));
      expect(document.items[0]).toMatchObject({ id: 'tx-1', c: 'groceries' });
      // Float32 bytes, not an array of numbers: an index of a budget's whole
      // history has to stay a size the server can read back.
      expect(typeof document.items[0].v).toBe('string');
    });

    it('reads back what a previous process wrote', async () => {
      await request(app)
        .post('/index/upsert')
        .send({ budgetKey: 'budget-1', items: [item()] });
      flushAll();
      resetIndexes();

      const res = await request(app)
        .post('/index/query')
        .send({
          budgetKey: 'budget-1',
          vector: [1, 0, 0],
          filters: [indexFilter({ category: 'groceries' })],
        });

      expect(
        res.body.data.results[0].map((match: { id: string }) => match.id),
      ).toEqual(['tx-1']);
    });

    it('refuses an index request without a budget', async () => {
      const res = await request(app)
        .post('/index/upsert')
        .send({ items: [item()] });
      expect(res.status).toBe(400);
    });
  });
});
