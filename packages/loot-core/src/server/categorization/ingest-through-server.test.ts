import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as asyncStorage from '#platform/server/asyncStorage';
import { fetch } from '#platform/server/fetch';
import * as db from '#server/db';
import { loadMappings } from '#server/db/mappings';
import { setServer } from '#server/server-config';
import {
  clearCategorizationPlugins,
  getCategorizationPlugins,
} from '#server/transactions/categorization-plugins';
import { loadRules } from '#server/transactions/transaction-rules';

import { autoCategorizeIngestedTransactions } from './on-ingest';
import { unregisterLlmCategorizationPlugin } from './provider';
import { LLM_CATEGORIZATION_PREF_KEYS } from './settings';

// The alias is the platform entry point. Pointing it at the browser build is how
// these tests run the web deployment's path — the same modules, the same ingest
// hook, with the Actual server replaced by a stubbed fetch.
vi.mock('#server/categorization/provider', () => import('./provider'));
vi.mock('#platform/server/fetch');
vi.mock('#server/prefs', () => ({
  getPrefs: () => ({ id: 'budget-1', cloudFileId: 'file-1' }),
}));

const mockedFetch = vi.mocked(fetch);

const CATEGORY = 'groceries';

function json(data: unknown) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    text: () => Promise.resolve(JSON.stringify({ status: 'ok', data })),
  } as unknown as Response;
}

function pathOf(call: [RequestInfo | URL, RequestInit?]) {
  return String(call[0]).replace('https://server.test/categorization/', '');
}

function bodyOf(call: [RequestInfo | URL, RequestInit?]) {
  return JSON.parse(String(call[1]?.body)) as Record<string, unknown>;
}

describe('categorizing an ingest in a browser', () => {
  const storage = new Map<string, unknown>();
  const seen: string[] = [];

  beforeEach(async () => {
    vi.clearAllMocks();
    storage.clear();
    seen.length = 0;
    setServer('https://server.test');
    clearCategorizationPlugins();
    unregisterLlmCategorizationPlugin();

    vi.mocked(asyncStorage.multiGet).mockImplementation(
      async keys =>
        Object.fromEntries(keys.map(key => [key, storage.get(key)])) as Awaited<
          ReturnType<typeof asyncStorage.multiGet>
        >,
    );
    vi.mocked(asyncStorage.getItem).mockImplementation(async key =>
      key === 'user-token'
        ? 'session-token'
        : (storage.get(key) as string | number | boolean | null | undefined),
    );

    mockedFetch.mockImplementation(
      async (...args: Parameters<typeof fetch>) => {
        const path = pathOf(args as [string, RequestInit]);
        seen.push(path);

        if (path === 'status') {
          return json({ supported: true, hasApiKey: true });
        }
        if (path === 'embeddings') {
          return json({ data: [{ embedding: [1, 0, 0] }] });
        }
        if (path === 'index/query') {
          // The labelled example the judge is shown comes back as an id; the
          // transaction itself is read from the budget.
          return json({
            results: [
              [
                {
                  id: 'known',
                  score: 0.98,
                  metadata: { category: CATEGORY },
                },
              ],
            ],
          });
        }
        if (path === 'index/state') {
          return json({ count: 1 });
        }
        if (path === 'chat') {
          return json({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reasoning: 'The labelled example is the same merchant.',
                    category: CATEGORY,
                    confidence: 0.9,
                  }),
                },
              },
            ],
          });
        }
        return json({});
      },
    );

    await global.emptyDatabase()();
    await loadMappings();
    await loadRules();

    await db.insertAccount({ id: 'checking', name: 'Checking' });
    await db.insertCategoryGroup({ id: 'group', name: 'Expenses' });
    await db.insertCategory({
      id: CATEGORY,
      name: 'Groceries',
      cat_group: 'group',
    });
    await db.insertTransaction({
      id: 'known',
      account: 'checking',
      date: '2024-01-01',
      amount: -900,
      notes: 'weekly shop',
      category: CATEGORY,
    });
    await db.insertTransaction({
      id: 'ingested',
      account: 'checking',
      date: '2024-02-01',
      amount: -1200,
      category: null,
    });
  });

  afterEach(async () => {
    clearCategorizationPlugins();
    setServer(null);
    await asyncStorage.multiRemove([...LLM_CATEGORIZATION_PREF_KEYS]);
  });

  it('asks its server, and saves the category the judge picked', async () => {
    const results = await autoCategorizeIngestedTransactions(['ingested']);

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      transactionId: 'ingested',
      status: 'categorized',
      category: CATEGORY,
      confidence: 0.9,
    });
    expect(await db.getTransaction('ingested')).toMatchObject({
      category: CATEGORY,
    });
    expect(getCategorizationPlugins().map(plugin => plugin.id)).toEqual([
      'actual-default-embedding-llm-judge',
    ]);
  });

  it('makes the model calls on the server, never here', async () => {
    await autoCategorizeIngestedTransactions(['ingested']);

    expect(seen).toContain('status');
    expect(seen).toContain('embeddings');
    expect(seen).toContain('chat');
    expect(seen.every(path => path.startsWith('/'))).toBe(false);
    expect(seen.every(path => !path.includes('openrouter.ai'))).toBe(true);
  });

  it('sends the session token and never an API key', async () => {
    await autoCategorizeIngestedTransactions(['ingested']);

    for (const call of mockedFetch.mock.calls) {
      expect(bodyOf(call as [string, RequestInit])).toMatchObject({
        token: 'session-token',
      });
      expect(JSON.stringify(bodyOf(call as [string, RequestInit]))).not.toMatch(
        /sk-or/,
      );
    }
  });

  it('looks the labelled examples up in the budget rather than the server', async () => {
    await autoCategorizeIngestedTransactions(['ingested']);

    const chat = mockedFetch.mock.calls.find(
      call => pathOf(call as [string, RequestInit]) === 'chat',
    );
    expect(chat).toBeDefined();
    const body = JSON.stringify(bodyOf(chat as [string, RequestInit]));
    // The reference transaction the judge was shown is the one the budget has.
    expect(body).toContain('known');
    expect(body).toContain('weekly shop');
  });

  it('leaves the ingest alone when the server cannot categorize', async () => {
    mockedFetch.mockImplementation(
      async (...args: Parameters<typeof fetch>) => {
        const path = pathOf(args as [string, RequestInit]);
        if (path === 'status') {
          return json({ supported: false, hasApiKey: false });
        }
        throw new Error(`unexpected call ${path}`);
      },
    );

    const results = await autoCategorizeIngestedTransactions(['ingested']);

    expect(results).toEqual([]);
    expect(await db.getTransaction('ingested')).toMatchObject({
      category: null,
    });
  });

  it('does not break the ingest when the server refuses a call', async () => {
    mockedFetch.mockImplementation(
      async (...args: Parameters<typeof fetch>) => {
        const path = pathOf(args as [string, RequestInit]);
        if (path === 'status') {
          return json({ supported: true, hasApiKey: true });
        }
        if (path === 'chat') {
          return {
            ok: false,
            status: 502,
            headers: new Headers({ 'Content-Type': 'application/json' }),
            text: () =>
              Promise.resolve(
                JSON.stringify({ status: 'error', reason: 'bad-gateway' }),
              ),
          } as unknown as Response;
        }
        return json({
          data: [{ embedding: [1, 0, 0] }],
          results: [[]],
          count: 0,
        });
      },
    );

    const results = await autoCategorizeIngestedTransactions(['ingested']);

    // A model failure is the registry's to swallow, so the ingest sees no
    // suggestion: the transaction stays exactly as it was written.
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('no-suggestion');
    expect(await db.getTransaction('ingested')).toMatchObject({
      category: null,
    });
  });
});
