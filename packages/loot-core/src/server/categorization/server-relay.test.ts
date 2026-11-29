import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as asyncStorage from '#platform/server/asyncStorage';
import { fetch } from '#platform/server/fetch';
import { setServer } from '#server/server-config';

import {
  createServerCallLogger,
  createServerRelayPlugin,
  getServerCategorizationStatus,
  hasCategorizationServer,
  requestServerCategorization,
  resetServerCategorizationStatus,
} from './server-relay';

vi.mock('#platform/server/fetch');
vi.mock('./describe-error', async () => {
  const actual =
    await vi.importActual<Record<string, unknown>>('./describe-error');
  return {
    ...actual,
    // The diagnostics in this file are about which endpoint was called, not
    // about redacting a real credential.
    describeError: (error: unknown) => ({ error: String(error) }),
  };
});

const mockedFetch = vi.mocked(fetch);

function ok(data: unknown) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    text: () => Promise.resolve(JSON.stringify({ status: 'ok', data })),
  } as unknown as Response;
}

function fail(status: number, reason: string) {
  return {
    ok: false,
    status,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    text: () => Promise.resolve(JSON.stringify({ status: 'error', reason })),
  } as unknown as Response;
}

function bodyOf(call: [RequestInfo | URL, RequestInit?]) {
  return JSON.parse(String(call[1]?.body)) as Record<string, unknown>;
}

function urlOf(call: [RequestInfo | URL, RequestInit?]) {
  return String(call[0]);
}

describe('the server relay', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetServerCategorizationStatus();
    setServer('https://server.test');
    vi.mocked(asyncStorage.getItem).mockResolvedValue('session-token');
    mockedFetch.mockResolvedValue(ok({ supported: true, hasApiKey: true }));
  });

  afterEach(() => {
    setServer(null);
  });

  describe('the capability check', () => {
    it('asks the connected server, with the session token', async () => {
      await expect(getServerCategorizationStatus()).resolves.toEqual({
        supported: true,
        hasApiKey: true,
      });

      expect(urlOf(mockedFetch.mock.calls[0])).toBe(
        'https://server.test/categorization/status',
      );
      expect(bodyOf(mockedFetch.mock.calls[0])).toMatchObject({
        token: 'session-token',
      });
    });

    it('is cached, so an ingest does not probe per transaction', async () => {
      await getServerCategorizationStatus();
      await getServerCategorizationStatus();

      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });

    it('asks again when told the answer may have changed', async () => {
      await getServerCategorizationStatus();
      await getServerCategorizationStatus({ force: true });

      expect(mockedFetch).toHaveBeenCalledTimes(2);
    });

    it('tells a server that has no key apart from one that cannot categorize', async () => {
      mockedFetch.mockResolvedValue(ok({ supported: true, hasApiKey: false }));

      await expect(getServerCategorizationStatus()).resolves.toEqual({
        supported: true,
        hasApiKey: false,
      });
    });

    it('treats a server that does not know these endpoints as unavailable', async () => {
      mockedFetch.mockResolvedValue(fail(404, 'not-found'));

      await expect(getServerCategorizationStatus()).resolves.toEqual({
        supported: false,
        hasApiKey: false,
      });
    });

    it('is unavailable, and asks nothing, when there is no server', async () => {
      setServer(null);

      await expect(getServerCategorizationStatus()).resolves.toEqual({
        supported: false,
        hasApiKey: false,
      });
      expect(hasCategorizationServer()).toBe(false);
      expect(mockedFetch).not.toHaveBeenCalled();
    });
  });

  describe('the transports', () => {
    it('sends a chat request to the server instead of to OpenRouter', async () => {
      mockedFetch.mockResolvedValue(
        ok({ choices: [{ message: { content: '{}', reasoning: null } }] }),
      );
      const plugin = createServerRelayPlugin({ id: 'relay-test' });

      const response = await plugin.sendChatCompletion({
        model: 'google/gemini-3.5-flash-lite',
        messages: [{ role: 'user', content: 'hello' }],
        maxTokens: 2000,
      });

      expect(response).toEqual({
        choices: [{ message: { content: '{}', reasoning: null } }],
      });
      const url = urlOf(mockedFetch.mock.calls.at(-1) as [string, RequestInit]);
      expect(url).toBe('https://server.test/categorization/chat');
      expect(
        bodyOf(mockedFetch.mock.calls.at(-1) as [string, RequestInit]).request,
      ).toMatchObject({
        model: 'google/gemini-3.5-flash-lite',
        maxTokens: 2000,
      });
    });

    it('sends an embedding request the same way', async () => {
      mockedFetch.mockResolvedValue(ok({ data: [{ embedding: [1, 2, 3] }] }));
      const plugin = createServerRelayPlugin({ id: 'relay-test' });

      const response = await plugin.sendEmbedding({
        model: 'openai/text-embedding-3-small',
        input: 'groceries',
      });

      expect(response.data[0].embedding).toEqual([1, 2, 3]);
      expect(
        urlOf(mockedFetch.mock.calls.at(-1) as [string, RequestInit]),
      ).toBe('https://server.test/categorization/embeddings');
    });

    it('still declines everything it is asked to categorize', () => {
      const plugin = createServerRelayPlugin({ id: 'relay-test' });

      // The base plugin owns the transports only; the layers built on it decide.
      expect(plugin.needsCategorizedTransactions).toBe(false);
      expect(plugin.openRouter).toBeUndefined();
    });

    it('raises the server failure so the plugin can report it', async () => {
      mockedFetch.mockResolvedValue(fail(503, 'openrouter-not-configured'));
      const plugin = createServerRelayPlugin({ id: 'relay-test' });

      await expect(
        plugin.sendChatCompletion({
          model: 'a/b',
          messages: [{ role: 'user', content: 'x' }],
        }),
      ).rejects.toThrow('openrouter-not-configured');
    });
  });

  describe('requestServerCategorization', () => {
    it('unwraps the server envelope and keeps the session token out of the result', async () => {
      mockedFetch.mockResolvedValue(ok({ count: 12 }));

      await expect(
        requestServerCategorization('index/state', { budgetKey: 'budget-1' }),
      ).resolves.toEqual({ count: 12 });
    });
  });

  describe('the call logger', () => {
    it('describes calls without payloads, and never throws', () => {
      const log = createServerCallLogger('relay-test');

      expect(log.file).toBeNull();
      expect(log.logContent).toBe(false);
      expect(log.preview([{ payee_name: 'Whole Foods' }])).toBeUndefined();
      expect(() => log.log('call.start', { model: 'a/b' })).not.toThrow();

      const call = log.start('chat', { model: 'a/b' });
      expect(() => call.succeed({ choiceCount: 1 })).not.toThrow();
      expect(() => call.fail(new Error('boom'))).not.toThrow();
    });
  });
});
