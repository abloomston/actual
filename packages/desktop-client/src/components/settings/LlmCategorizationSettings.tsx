import { useEffect, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';

import { Input } from '@actual-app/components/input';
import { Text } from '@actual-app/components/text';
import { theme } from '@actual-app/components/theme';
import { View } from '@actual-app/components/view';
import { send } from '@actual-app/core/platform/client/connection';
import type { LlmCategorizationStatus } from '@actual-app/core/server/categorization/app';

import { Checkbox, FormField, FormLabel } from '#components/forms';
import { useGlobalPref } from '#hooks/useGlobalPref';

import { Setting } from './UI';

type CommitFieldProps = {
  id: string;
  label: string;
  value: string | number | null | undefined;
  placeholder: string;
  inputMode?: 'text' | 'numeric' | 'decimal';
  disabled?: boolean;
  hint?: string;
  onCommit: (value: string) => void;
};

/**
 * A single text/number field that commits when it loses focus or the user
 * presses Enter, not on every keystroke. Each commit can rebuild the
 * categorization stack on the server, so typing must not do that.
 */
function CommitField({
  id,
  label,
  value,
  placeholder,
  inputMode = 'text',
  disabled = false,
  hint,
  onCommit,
}: CommitFieldProps) {
  const [text, setText] = useState(value == null ? '' : String(value));

  useEffect(() => {
    setText(value == null ? '' : String(value));
  }, [value]);

  return (
    <FormField>
      <FormLabel htmlFor={id} title={label} />
      <Input
        id={id}
        inputMode={inputMode}
        disabled={disabled}
        value={text}
        placeholder={placeholder}
        onChangeValue={setText}
        onUpdate={onCommit}
        onEnter={onCommit}
      />
      {hint ? (
        <Text style={{ color: theme.pageTextLight, fontSize: 13 }}>{hint}</Text>
      ) : null}
    </FormField>
  );
}

function parseNumberPreferenceValue(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === '') {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Settings for the server-side LLM categorization stack.
 *
 * These are global (server) preferences: they configure the process that calls
 * the model, and the API key itself is never a preference — it stays in the
 * server environment, so this panel only reports whether one is configured.
 */
export function LlmCategorizationSettings() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<LlmCategorizationStatus | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const onSaved = () => setRefreshKey(key => key + 1);

  const [enabledPref, setEnabledPref] = useGlobalPref(
    'llmCategorizationEnabled',
    onSaved,
  );
  const [autoOnIngest, setAutoOnIngest] = useGlobalPref(
    'llmCategorizeOnIngest',
    onSaved,
  );
  const [model, setModel] = useGlobalPref('llmCategorizationModel', onSaved);
  const [embeddingModel, setEmbeddingModel] = useGlobalPref(
    'llmCategorizationEmbeddingModel',
    onSaved,
  );
  const [maxTokens, setMaxTokens] = useGlobalPref(
    'llmCategorizationMaxTokens',
    onSaved,
  );
  const [temperature, setTemperature] = useGlobalPref(
    'llmCategorizationTemperature',
    onSaved,
  );
  const [minConfidence, setMinConfidence] = useGlobalPref(
    'llmCategorizationMinConfidence',
    onSaved,
  );

  useEffect(() => {
    let cancelled = false;
    send('categorization/llm-status')
      .then(nextStatus => {
        if (!cancelled) {
          setStatus(nextStatus);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStatus(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  // Unset means "whatever the server resolves as the default", which is
  // enabled when the server has an OpenRouter key.
  const enabled = enabledPref ?? status?.hasApiKey ?? false;
  const fieldsDisabled = !enabled;

  return (
    <Setting>
      <Text>
        <Trans>
          <strong>LLM transaction categorization</strong> runs on the Actual
          server: it embeds your categorized transactions and asks a model to
          pick a category for the ones that have none. Requests go to OpenRouter
          with zero-data-retention endpoints only.
        </Trans>
      </Text>

      {status && !status.supported ? (
        <Text style={{ color: theme.pageTextDark }}>
          <Trans>
            This budget runs entirely in your browser, which cannot call
            OpenRouter. Open your budget on an Actual server to use LLM
            categorization.
          </Trans>
        </Text>
      ) : null}

      <Text style={{ color: theme.pageTextSubdued }}>
        {status == null ? (
          <Trans>Checking the server…</Trans>
        ) : status.hasApiKey ? (
          <Trans>An OpenRouter API key is configured on the server.</Trans>
        ) : (
          <Trans>
            Set <code>ACTUAL__OPENROUTER_API_KEY</code> in the server
            environment to enable LLM categorization.
          </Trans>
        )}
      </Text>

      <View style={{ flexDirection: 'column', gap: 10 }}>
        <Text style={{ display: 'flex' }}>
          <Checkbox
            id="settings-llmCategorizationEnabled"
            checked={enabled}
            disabled={status != null && !status.hasApiKey}
            onChange={e => setEnabledPref(e.currentTarget.checked)}
          />
          <label htmlFor="settings-llmCategorizationEnabled">
            <Trans>Enable LLM categorization</Trans>
          </label>
        </Text>
        <Text style={{ display: 'flex' }}>
          <Checkbox
            id="settings-llmCategorizeOnIngest"
            checked={autoOnIngest ?? true}
            disabled={fieldsDisabled}
            onChange={e => setAutoOnIngest(e.currentTarget.checked)}
          />
          <label htmlFor="settings-llmCategorizeOnIngest">
            <Trans>
              Categorize new synced and imported transactions automatically
            </Trans>
          </label>
        </Text>
      </View>

      <CommitField
        id="settings-llmCategorizationModel"
        label={t('LLM judge model')}
        value={model}
        placeholder={status?.model ?? t('Server default')}
        disabled={fieldsDisabled}
        onCommit={value => setModel(value.trim())}
      />

      <CommitField
        id="settings-llmCategorizationEmbeddingModel"
        label={t('Embedding model')}
        value={embeddingModel}
        placeholder={status?.embeddingModel ?? t('Server default')}
        disabled={fieldsDisabled}
        onCommit={value => setEmbeddingModel(value.trim())}
      />

      <CommitField
        id="settings-llmCategorizationMaxTokens"
        label={t('Max completion tokens')}
        value={maxTokens}
        placeholder={String(status?.maxTokens ?? 2000)}
        inputMode="numeric"
        disabled={fieldsDisabled}
        onCommit={value => setMaxTokens(parseNumberPreferenceValue(value))}
      />

      <CommitField
        id="settings-llmCategorizationTemperature"
        label={t('Temperature (leave blank to omit)')}
        value={temperature}
        placeholder={
          status?.temperature == null
            ? t('Model default')
            : String(status.temperature)
        }
        inputMode="decimal"
        disabled={fieldsDisabled}
        hint={t('Between 0 and 2. Blank sends no temperature at all.')}
        onCommit={value => setTemperature(parseNumberPreferenceValue(value))}
      />

      <CommitField
        id="settings-llmCategorizationMinConfidence"
        label={t('Minimum confidence')}
        value={minConfidence}
        placeholder={String(status?.minConfidence ?? 0)}
        inputMode="decimal"
        disabled={fieldsDisabled}
        hint={t('Between 0 and 1. Predictions below this are not saved.')}
        onCommit={value => setMinConfidence(parseNumberPreferenceValue(value))}
      />
    </Setting>
  );
}
