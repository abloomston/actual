import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as asyncStorage from '#platform/server/asyncStorage';
import { handlers } from '#server/main';
import { runHandler } from '#server/mutators';

vi.mock('#server/categorization/provider', async () => {
  // The real provider, with only the registration swapped: what is being tested
  // here is what the handler reports, not how the stack is built.
  const actual = await vi.importActual<Record<string, unknown>>(
    '#server/categorization/provider',
  );
  return {
    ...actual,
    ensureLlmCategorizationPlugin: vi.fn(async () => true),
    unregisterLlmCategorizationPlugin: vi.fn(),
  };
});

describe('LLM categorization status handler', () => {
  const originalApiKey = process.env.ACTUAL__OPENROUTER_API_KEY;
  const storage = new Map<string, unknown>();

  beforeEach(() => {
    storage.clear();
    delete process.env.ACTUAL__OPENROUTER_API_KEY;

    vi.mocked(asyncStorage.multiGet).mockImplementation(async keys => {
      return Object.fromEntries(
        keys.map(key => [key, storage.get(key)]),
      ) as Awaited<ReturnType<typeof asyncStorage.multiGet>>;
    });
  });

  afterEach(() => {
    if (originalApiKey === undefined) {
      delete process.env.ACTUAL__OPENROUTER_API_KEY;
    } else {
      process.env.ACTUAL__OPENROUTER_API_KEY = originalApiKey;
    }
  });

  it('reports the resolved settings so the page can show what is in effect', async () => {
    const status = await runHandler(handlers['categorization/llm-status']);

    expect(status).toEqual({
      supported: true,
      hasApiKey: false,
      enabled: false,
      autoCategorizeOnIngest: true,
      model: 'google/gemini-3.5-flash-lite',
      embeddingModel: 'openai/text-embedding-3-small',
      maxTokens: 2000,
      minConfidence: 0,
      nearestTransactionsPerCategory: 5,
    });
  });

  it('reflects the stored preferences', async () => {
    process.env.ACTUAL__OPENROUTER_API_KEY = 'sk-or-secret';
    storage.set('llm-categorization-model', 'openai/gpt-5-mini');
    storage.set('llm-categorize-on-ingest', false);
    storage.set('llm-categorization-min-confidence', 0.8);

    const status = await runHandler(handlers['categorization/llm-status']);

    expect(status).toMatchObject({
      hasApiKey: true,
      enabled: true,
      autoCategorizeOnIngest: false,
      model: 'openai/gpt-5-mini',
      minConfidence: 0.8,
    });
  });

  it('never returns the API key itself', async () => {
    process.env.ACTUAL__OPENROUTER_API_KEY = 'sk-or-secret';

    const status = await runHandler(handlers['categorization/llm-status']);

    expect(JSON.stringify(status)).not.toContain('sk-or-secret');
    expect(Object.keys(status)).not.toContain('apiKey');
  });
});
