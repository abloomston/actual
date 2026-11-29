import { send } from '@actual-app/core/platform/client/connection';
import type { LlmCategorizationStatus } from '@actual-app/core/server/categorization/app';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LlmCategorizationSettings } from './LlmCategorizationSettings';

const globalPrefs: Record<string, unknown> = {};
const globalSetters: Record<string, ReturnType<typeof vi.fn>> = {};

function setterFor(name: string) {
  globalSetters[name] ??= vi.fn();
  return globalSetters[name];
}

vi.mock('#hooks/useGlobalPref', () => ({
  useGlobalPref: (name: string) => [globalPrefs[name], setterFor(name)],
}));

vi.mock('@actual-app/core/platform/client/connection', () => ({
  send: vi.fn(),
  listen: vi.fn(() => vi.fn()),
}));

function statusFor(overrides: Partial<LlmCategorizationStatus> = {}) {
  const status: LlmCategorizationStatus = {
    supported: true,
    hasApiKey: true,
    enabled: true,
    autoCategorizeOnIngest: true,
    model: 'google/gemini-3.5-flash-lite',
    embeddingModel: 'openai/text-embedding-3-small',
    maxTokens: 2000,
    minConfidence: 0,
    nearestTransactionsPerCategory: 5,
    ...overrides,
  };
  vi.mocked(send).mockResolvedValue(status);
  return status;
}

describe('LlmCategorizationSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(globalPrefs)) {
      delete globalPrefs[key];
    }
    statusFor();
  });

  it('asks the server what it is actually running with', async () => {
    render(<LlmCategorizationSettings />);

    await waitFor(() =>
      expect(send).toHaveBeenCalledWith('categorization/llm-status'),
    );
    expect(
      screen.getByText('An OpenRouter API key is configured on the server.'),
    ).toBeInTheDocument();
  });

  it('is checked by default when the server has a key', async () => {
    render(<LlmCategorizationSettings />);

    await waitFor(() =>
      expect(
        screen.getByRole('checkbox', { name: 'Enable LLM categorization' }),
      ).toBeChecked(),
    );
  });

  it('explains that a server without a key cannot categorize', async () => {
    statusFor({ hasApiKey: false, enabled: false });

    render(<LlmCategorizationSettings />);

    await waitFor(() =>
      expect(
        screen.getByRole('checkbox', { name: 'Enable LLM categorization' }),
      ).not.toBeChecked(),
    );
    expect(
      screen.getByText(/ACTUAL__OPENROUTER_API_KEY/, { exact: false }),
    ).toBeInTheDocument();
    // Nothing can be enabled without credentials.
    expect(
      screen.getByRole('checkbox', { name: 'Enable LLM categorization' }),
    ).toBeDisabled();
  });

  it('honours an explicit disabled preference', () => {
    globalPrefs['llmCategorizationEnabled'] = false;

    render(<LlmCategorizationSettings />);

    expect(
      screen.getByRole('checkbox', { name: 'Enable LLM categorization' }),
    ).not.toBeChecked();
  });

  it('saves the enable and ingest toggles', async () => {
    render(<LlmCategorizationSettings />);

    await waitFor(() =>
      expect(
        screen.getByRole('checkbox', { name: 'Enable LLM categorization' }),
      ).toBeChecked(),
    );

    fireEvent.click(
      screen.getByRole('checkbox', { name: 'Enable LLM categorization' }),
    );
    expect(globalSetters['llmCategorizationEnabled']).toHaveBeenCalledWith(
      false,
    );

    fireEvent.click(
      screen.getByRole('checkbox', {
        name: 'Categorize new synced and imported transactions automatically',
      }),
    );
    expect(globalSetters['llmCategorizeOnIngest']).toHaveBeenCalledWith(false);
  });

  it('commits the models on blur and on Enter', async () => {
    render(<LlmCategorizationSettings />);

    fireEvent.change(screen.getByLabelText('LLM judge model'), {
      target: { value: 'openai/gpt-5-mini' },
    });
    fireEvent.blur(screen.getByLabelText('LLM judge model'));

    expect(globalSetters['llmCategorizationModel']).toHaveBeenCalledWith(
      'openai/gpt-5-mini',
    );

    fireEvent.change(screen.getByLabelText('Embedding model'), {
      target: { value: 'openai/text-embedding-3-large' },
    });
    // The field commits on keyup, not keydown.
    fireEvent.keyUp(screen.getByLabelText('Embedding model'), {
      key: 'Enter',
    });

    expect(
      globalSetters['llmCategorizationEmbeddingModel'],
    ).toHaveBeenCalledWith('openai/text-embedding-3-large');
  });

  it('saves numeric settings, and null to use the server default', () => {
    render(<LlmCategorizationSettings />);

    fireEvent.change(screen.getByLabelText('Max completion tokens'), {
      target: { value: '4000' },
    });
    fireEvent.blur(screen.getByLabelText('Max completion tokens'));
    expect(globalSetters['llmCategorizationMaxTokens']).toHaveBeenCalledWith(
      4000,
    );

    fireEvent.change(screen.getByLabelText('Minimum confidence'), {
      target: { value: '' },
    });
    fireEvent.blur(screen.getByLabelText('Minimum confidence'));
    expect(
      globalSetters['llmCategorizationMinConfidence'],
    ).toHaveBeenCalledWith(null);
  });

  it('shows the effective values as placeholders when nothing is saved', async () => {
    statusFor({ model: 'anthropic/claude-opus-4.1' });
    render(<LlmCategorizationSettings />);

    await waitFor(() =>
      expect(screen.getByLabelText('LLM judge model')).toHaveValue(''),
    );
    expect(
      screen.getByPlaceholderText('anthropic/claude-opus-4.1'),
    ).toBeInTheDocument();
  });

  it('disables the model fields while the feature is off', () => {
    globalPrefs['llmCategorizationEnabled'] = false;

    render(<LlmCategorizationSettings />);

    expect(screen.getByLabelText('LLM judge model')).toBeDisabled();
    expect(screen.getByLabelText('Embedding model')).toBeDisabled();
    expect(
      screen.getByRole('checkbox', {
        name: 'Categorize new synced and imported transactions automatically',
      }),
    ).toBeDisabled();
  });

  it('says so when the budget is not running on a server', async () => {
    statusFor({ supported: false });

    render(<LlmCategorizationSettings />);

    await waitFor(() =>
      expect(
        screen.getByText(/runs entirely in your browser/, { exact: false }),
      ).toBeInTheDocument(),
    );
  });
});
