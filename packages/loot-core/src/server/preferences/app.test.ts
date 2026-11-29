import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as asyncStorage from '#platform/server/asyncStorage';
import { ensureLlmCategorizationPlugin } from '#server/categorization/provider';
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

describe('global amount abbreviation preference', () => {
  const storage = new Map<string, unknown>();

  beforeEach(() => {
    storage.clear();
    storage.set('document-dir', '/test');
    vi.clearAllMocks();
    vi.mocked(asyncStorage.setItem).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    vi.mocked(asyncStorage.multiGet).mockImplementation(async keys => {
      return Object.fromEntries(
        keys.map(key => [key, storage.get(key)]),
      ) as Awaited<ReturnType<typeof asyncStorage.multiGet>>;
    });
  });

  it('saves and loads the selected abbreviation targets', async () => {
    await runHandler(handlers['save-global-prefs'], {
      abbreviateAmounts: ['accounts', 'budget'],
    });

    const preferences = await runHandler(handlers['load-global-prefs']);

    expect(preferences.abbreviateAmounts).toEqual(['accounts', 'budget']);
  });

  it('preserves the legacy account-pane setting when loading preferences', async () => {
    storage.set('abbreviate-sidebar-balances', false);

    const preferences = await runHandler(handlers['load-global-prefs']);

    expect(preferences.abbreviateAmounts).toEqual([]);
  });

  it('defaults to abbreviating account balances for existing users', async () => {
    const preferences = await runHandler(handlers['load-global-prefs']);

    expect(preferences.abbreviateAmounts).toEqual(['accounts']);
  });

  it('defaults to hiding past budget months without transactions', async () => {
    const preferences = await runHandler(handlers['load-global-prefs']);

    expect(preferences.hideBudgetMonthsWithNoTransactions).toBe(true);
  });

  it('saves and loads the budget month visibility preference', async () => {
    await runHandler(handlers['save-global-prefs'], {
      hideBudgetMonthsWithNoTransactions: false,
    });

    const preferences = await runHandler(handlers['load-global-prefs']);

    expect(preferences.hideBudgetMonthsWithNoTransactions).toBe(false);
  });
});

describe('LLM categorization preferences', () => {
  const storage = new Map<string, unknown>();

  beforeEach(() => {
    storage.clear();
    storage.set('document-dir', '/test');
    vi.clearAllMocks();
    vi.mocked(asyncStorage.setItem).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    vi.mocked(asyncStorage.multiGet).mockImplementation(async keys => {
      return Object.fromEntries(
        keys.map(key => [key, storage.get(key)]),
      ) as Awaited<ReturnType<typeof asyncStorage.multiGet>>;
    });
  });

  it('saves and loads every categorization setting', async () => {
    await runHandler(handlers['save-global-prefs'], {
      llmCategorizationEnabled: true,
      llmCategorizeOnIngest: false,
      llmCategorizationModel: 'openai/gpt-5-mini',
      llmCategorizationEmbeddingModel: 'openai/text-embedding-3-large',
      llmCategorizationMaxTokens: 3000,
      llmCategorizationMinConfidence: 0.7,
    });

    const preferences = await runHandler(handlers['load-global-prefs']);

    expect(preferences).toMatchObject({
      llmCategorizationEnabled: true,
      llmCategorizeOnIngest: false,
      llmCategorizationModel: 'openai/gpt-5-mini',
      llmCategorizationEmbeddingModel: 'openai/text-embedding-3-large',
      llmCategorizationMaxTokens: 3000,
      llmCategorizationMinConfidence: 0.7,
    });
    expect(storage.get('llm-categorization-model')).toBe('openai/gpt-5-mini');
  });

  it('leaves the enable setting unset until the user chooses', async () => {
    const preferences = await runHandler(handlers['load-global-prefs']);

    expect(preferences.llmCategorizationEnabled).toBeUndefined();
    // The server default is "enabled when it has an OpenRouter key", so the
    // stored preference must not silently become `false`.
    expect(storage.get('llm-categorization-enabled')).toBeUndefined();
  });

  it('stores a null number so the server falls back to its default', async () => {
    await runHandler(handlers['save-global-prefs'], {
      llmCategorizationTemperature: null,
    });

    const preferences = await runHandler(handlers['load-global-prefs']);

    expect(preferences.llmCategorizationTemperature).toBeNull();
    expect(storage.get('llm-categorization-temperature')).toBeNull();
  });

  it('rebuilds the plugin stack when a categorization setting changes', async () => {
    await runHandler(handlers['save-global-prefs'], {
      llmCategorizationModel: 'openai/gpt-5-mini',
    });

    expect(ensureLlmCategorizationPlugin).toHaveBeenCalledTimes(1);
  });

  it('does not touch the plugin stack for unrelated preferences', async () => {
    await runHandler(handlers['save-global-prefs'], { maxMonths: 3 });

    expect(ensureLlmCategorizationPlugin).not.toHaveBeenCalled();
  });
});
