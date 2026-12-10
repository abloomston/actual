import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { handlers } from './app';

// The middleware is deliberately NOT mocked here: these routes speak for the
// server's OpenRouter key, so the first thing worth proving is that they answer
// only a signed-in session. The test fixture creates `valid-token` ✓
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

vi.mock('@openrouter/sdk', () => ({
  OpenRouter: class {
    readonly chat = { send: vi.fn() };
    readonly embeddings = { generate: vi.fn() };
  },
}));

const app = express();
app.use('/', handlers);

const ROUTES = [
  '/status',
  '/chat',
  '/embeddings',
  '/index/query',
  '/index/upsert',
  // Destructive, so it is the one route here that must not be reachable without a
  // session: an anonymous reset would throw away a budget's whole index.
  '/index/reset',
];

describe('categorization endpoints require a session', () => {
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'actual-categorization-auth-'));
    process.env.ACTUAL__OPENROUTER_API_KEY = 'sk-or-v1-abc123def456';
  });

  afterEach(() => {
    delete process.env.ACTUAL__OPENROUTER_API_KEY;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it.each(ROUTES)('%s refuses an anonymous request', async route => {
    const res = await request(app).post(route).send({});

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ status: 'error', reason: 'unauthorized' });
  });

  it('accepts a session the server issued', async () => {
    const res = await request(app)
      .post('/status')
      .set('x-actual-token', 'valid-token')
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ supported: true, hasApiKey: true });
  });
});
