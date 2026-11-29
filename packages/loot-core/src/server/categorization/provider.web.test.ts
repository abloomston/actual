import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as asyncStorage from '#platform/server/asyncStorage';
import { fetch } from '#platform/server/fetch';
import { setServer } from '#server/server-config';
import {
  clearCategorizationPlugins,
  getCategorizationPlugins,
} from '#server/transactions/categorization-plugins';

import {
  ensureLlmCategorizationPlugin,
  getLlmCategorizationStatus,
  isLlmCategorizationSupported,
  unregisterLlmCategorizationPlugin,
} from './provider';
import { LLM_CATEGORIZATION_PREF_KEYS } from './settings';

vi.mock('#platform/server/fetch');
vi.mock('#server/prefs', () => ({
  getPrefs: () => ({ id: 'budget-1', cloudFileId: 'file-1' }),
}));

const mockedFetch = vi.mocked(fetch);

const PLUGIN_ID = 'actual-default-embedding-llm-judge';

function respond(data: unknown) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    text: () => Promise.resolve(JSON.stringify({ status: 'ok', data })),
  } as unknown as Response;
}

function endpointsCalled() {
  return mockedFetch.mock.calls.map(call => String(call[0]));
}

describe('the browser build categorizes through its server', () => {
  const storage = new Map<string, unknown>();

  beforeEach(async () => {
    vi.clearAllMocks();
    setServer('https://server.test');
    storage.clear();
    delete process.env.ACTUAL__OPENROUTER_API_KEY;
    clearCategorizationPlugins();
    unregisterLlmCategorizationPlugin();

    vi.mocked(asyncStorage.multiGet).mockImplementation(
      async keys =>
        Object.fromEntries(keys.map(key => [key, storage.get(key)])) as Awaited<
          ReturnType<typeof asyncStorage.multiGet>
        >,
    );
    vi.mocked(asyncStorage.setItem).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    vi.mocked(asyncStorage.getItem).mockImplementation(async key =>
      key === 'user-token'
        ? 'session-token'
        : (storage.get(key) as string | number | boolean | null | undefined),
    );
  });

  afterEach(() => {
    unregisterLlmCategorizationPlugin();
    clearCategorizationPlugins();
    void asyncStorage.multiRemove([...LLM_CATEGORIZATION_PREF_KEYS]);
  });

  it('reports the key the server has, and never the key itself', async () => {
    mockedFetch.mockResolvedValue(
      respond({ supported: true, hasApiKey: true }),
    );

    const status = await getLlmCategorizationStatus();

    expect(status).toMatchObject({
      supported: true,
      hasApiKey: true,
      enabled: true,
    });
    expect(JSON.stringify(status)).not.toContain('sk-or');
    expect(endpointsCalled()[0]).toContain('/categorization/status');
  });

  it('is unsupported with no server, and asks nothing', async () => {
    setServer(null);

    expect(isLlmCategorizationSupported()).toBe(false);
    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(false);

    expect(mockedFetch).not.toHaveBeenCalled();
    expect(getCategorizationPlugins().map(plugin => plugin.id)).toEqual([]);
  });

  it('registers nothing when the reachable server has no key', async () => {
    mockedFetch.mockResolvedValue(
      respond({ supported: true, hasApiKey: false }),
    );

    // The server can be talked to, so this is not a browser-only budget; it just
    // has nothing to call, and the settings page has to be able to say so.
    expect(isLlmCategorizationSupported()).toBe(true);
    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(false);
    await expect(getLlmCategorizationStatus()).resolves.toMatchObject({
      supported: true,
      hasApiKey: false,
      enabled: false,
    });

    expect(getCategorizationPlugins()).toHaveLength(0);
  });

  it('registers the stack once the server says it can serve it', async () => {
    mockedFetch.mockResolvedValue(
      respond({ supported: true, hasApiKey: true }),
    );

    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(true);

    expect(getCategorizationPlugins().map(plugin => plugin.id)).toEqual([
      PLUGIN_ID,
    ]);

    // And it does not register twice while nothing changed.
    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(true);
    expect(getCategorizationPlugins()).toHaveLength(1);
  });

  it('rebuilds when a setting that shapes the stack changes', async () => {
    mockedFetch.mockResolvedValue(
      respond({ supported: true, hasApiKey: true }),
    );

    await ensureLlmCategorizationPlugin();
    storage.set('llm-categorization-model', 'openai/gpt-5-mini');

    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(true);

    // Still one plugin: the rebuild replaced it rather than stacking up.
    expect(getCategorizationPlugins()).toHaveLength(1);
  });

  it('stays off when the setting says so, even with a server that could', async () => {
    mockedFetch.mockResolvedValue(
      respond({ supported: true, hasApiKey: true }),
    );
    storage.set('llm-categorization-enabled', false);

    await expect(ensureLlmCategorizationPlugin()).resolves.toBe(false);
    expect(getCategorizationPlugins()).toHaveLength(0);

    await expect(getLlmCategorizationStatus()).resolves.toMatchObject({
      hasApiKey: true,
      enabled: false,
    });
  });

  it('drops the registration when the budget closes', async () => {
    mockedFetch.mockResolvedValue(
      respond({ supported: true, hasApiKey: true }),
    );
    await ensureLlmCategorizationPlugin();
    expect(getCategorizationPlugins()).toHaveLength(1);

    unregisterLlmCategorizationPlugin();

    expect(getCategorizationPlugins()).toHaveLength(0);
  });
});
