import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as asyncStorage from '#platform/server/asyncStorage';

import {
  DEFAULT_LLM_JUDGE_MAX_TOKENS,
  DEFAULT_LLM_JUDGE_MODEL,
  DEFAULT_OPENROUTER_EMBEDDING_MODEL,
  getLlmCategorizationSettings,
  getLlmCategorizationSignature,
  getOpenRouterApiKey,
  LLM_CATEGORIZATION_PREF_KEYS,
  resolveLlmCategorizationSettings,
} from './settings';

describe('LLM categorization settings', () => {
  const originalApiKey = process.env.ACTUAL__OPENROUTER_API_KEY;
  const storage = new Map<string, unknown>();

  beforeEach(() => {
    delete process.env.ACTUAL__OPENROUTER_API_KEY;
    storage.clear();
    vi.mocked(asyncStorage.setItem).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    vi.mocked(asyncStorage.multiGet).mockImplementation(async keys => {
      return Object.fromEntries(
        keys.map(key => [key, storage.get(key)]),
      ) as Awaited<ReturnType<typeof asyncStorage.multiGet>>;
    });
    vi.mocked(asyncStorage.multiRemove).mockImplementation(async keys => {
      for (const key of keys) {
        storage.delete(key);
      }
    });
  });

  afterEach(async () => {
    if (originalApiKey === undefined) {
      delete process.env.ACTUAL__OPENROUTER_API_KEY;
    } else {
      process.env.ACTUAL__OPENROUTER_API_KEY = originalApiKey;
    }
    await asyncStorage.multiRemove([...LLM_CATEGORIZATION_PREF_KEYS]);
  });

  it('is disabled when the server has no OpenRouter key', () => {
    const settings = resolveLlmCategorizationSettings({}, false);

    expect(settings).toMatchObject({
      hasApiKey: false,
      enabled: false,
      autoCategorizeOnIngest: true,
      model: DEFAULT_LLM_JUDGE_MODEL,
      embeddingModel: DEFAULT_OPENROUTER_EMBEDDING_MODEL,
      maxTokens: DEFAULT_LLM_JUDGE_MAX_TOKENS,
      minConfidence: 0,
    });
    expect(settings.temperature).toBeUndefined();
  });

  it('defaults to enabled when a key is present, and an explicit off wins', () => {
    expect(resolveLlmCategorizationSettings({}, true).enabled).toBe(true);

    expect(
      resolveLlmCategorizationSettings(
        { 'llm-categorization-enabled': false },
        true,
      ).enabled,
    ).toBe(false);
  });

  it('cannot be enabled without a key', () => {
    const settings = resolveLlmCategorizationSettings(
      { 'llm-categorization-enabled': true },
      false,
    );

    expect(settings.enabled).toBe(false);
    expect(settings.hasApiKey).toBe(false);
  });

  it('reads the models, token budget and confidence floor from preferences', () => {
    const settings = resolveLlmCategorizationSettings(
      {
        'llm-categorization-model': 'anthropic/claude-opus-4.1',
        'llm-categorization-embedding-model': 'openai/text-embedding-3-large',
        'llm-categorization-max-tokens': '4000',
        'llm-categorization-min-confidence': 0.7,
        'llm-categorization-temperature': 0.2,
      },
      true,
    );

    expect(settings.model).toBe('anthropic/claude-opus-4.1');
    expect(settings.embeddingModel).toBe('openai/text-embedding-3-large');
    expect(settings.maxTokens).toBe(4000);
    expect(settings.minConfidence).toBe(0.7);
    expect(settings.temperature).toBe(0.2);
  });

  it('falls back to the defaults for blank or out-of-range values', () => {
    const settings = resolveLlmCategorizationSettings(
      {
        'llm-categorization-model': '   ',
        'llm-categorization-embedding-model': '',
        'llm-categorization-max-tokens': 0,
        'llm-categorization-min-confidence': 5,
        'llm-categorization-temperature': 'nope',
      },
      true,
    );

    expect(settings.model).toBe(DEFAULT_LLM_JUDGE_MODEL);
    expect(settings.embeddingModel).toBe(DEFAULT_OPENROUTER_EMBEDDING_MODEL);
    expect(settings.maxTokens).toBe(DEFAULT_LLM_JUDGE_MAX_TOKENS);
    expect(settings.minConfidence).toBe(0);
    expect(settings.temperature).toBeUndefined();
  });

  it('treats a null number as "use the default"', () => {
    const settings = resolveLlmCategorizationSettings(
      { 'llm-categorization-max-tokens': null },
      true,
    );

    expect(settings.maxTokens).toBe(DEFAULT_LLM_JUDGE_MAX_TOKENS);
  });

  it('reads the stored preferences and the environment', async () => {
    process.env.ACTUAL__OPENROUTER_API_KEY = 'sk-or-test';
    await asyncStorage.setItem(
      'llm-categorization-model',
      'google/gemini-test',
    );
    await asyncStorage.setItem('llm-categorize-on-ingest', false);

    const settings = await getLlmCategorizationSettings();

    expect(getOpenRouterApiKey()).toBe('sk-or-test');
    expect(settings.hasApiKey).toBe(true);
    expect(settings.enabled).toBe(true);
    expect(settings.autoCategorizeOnIngest).toBe(false);
    expect(settings.model).toBe('google/gemini-test');
  });

  it('trims the API key and reports no key for a blank one', () => {
    process.env.ACTUAL__OPENROUTER_API_KEY = '   ';

    expect(getOpenRouterApiKey()).toBe('');
    expect(resolveLlmCategorizationSettings({}, false).enabled).toBe(false);
  });

  it('changes the signature when a model or the budget changes', async () => {
    const settings = resolveLlmCategorizationSettings({}, true);
    const signature = getLlmCategorizationSignature(settings, 'budget-1');

    expect(getLlmCategorizationSignature(settings, 'budget-1')).toBe(signature);
    expect(getLlmCategorizationSignature(settings, 'budget-2')).not.toBe(
      signature,
    );
    expect(
      getLlmCategorizationSignature(
        resolveLlmCategorizationSettings(
          { 'llm-categorization-model': 'x/y' },
          true,
        ),
        'budget-1',
      ),
    ).not.toBe(signature);
    // Ingest gating does not change the plugin, so it must not rebuild it.
    expect(
      getLlmCategorizationSignature(
        resolveLlmCategorizationSettings(
          { 'llm-categorize-on-ingest': false },
          true,
        ),
        'budget-1',
      ),
    ).toBe(signature);
  });
});
