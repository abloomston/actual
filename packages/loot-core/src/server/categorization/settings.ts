import * as asyncStorage from '#platform/server/asyncStorage';

/**
 * Settings for the server-side LLM categorization stack (OpenRouter embeddings
 * plus an LLM judge).
 *
 * This module is platform neutral on purpose: it only reads preferences and the
 * process environment. The Node-only plugin construction lives in
 * `provider.electron.ts`, so nothing in the browser bundle reaches
 * `@openrouter/sdk` or the file-backed vector store.
 */

/**
 * Environment variable holding the OpenRouter API key. The key is never a
 * preference: it stays in the server environment and is never logged or
 * returned to the client.
 */
export const OPENROUTER_API_KEY_ENV_VAR = 'ACTUAL__OPENROUTER_API_KEY';

/**
 * Default judge model. The judge can only run on a model that still has a Zero
 * Data Retention endpoint with structured-output support — see
 * `OPENROUTER-ZDR.md` next to the plugin implementations.
 */
export const DEFAULT_LLM_JUDGE_MODEL = 'google/gemini-3.5-flash-lite';

/** Default embedding model, chosen for a ZDR endpoint and low cost. */
export const DEFAULT_OPENROUTER_EMBEDDING_MODEL =
  'openai/text-embedding-3-small';

/** Default completion budget for the judge, sized for mandatory thinking. */
export const DEFAULT_LLM_JUDGE_MAX_TOKENS = 2000;

/** Default number of embedded neighbours handed to the judge per category. */
export const DEFAULT_NEAREST_TRANSACTIONS_PER_CATEGORY = 5;

/**
 * Default confidence floor. `0` keeps every prediction the judge makes, which
 * matches the behaviour of the MCP categorization tools.
 */
export const DEFAULT_LLM_CATEGORIZATION_MIN_CONFIDENCE = 0;

/** Folder (inside the server data dir) holding per-budget embedding indexes. */
export const EMBEDDING_INDEX_DIRNAME = '.actual-categorization-embeddings';

export type LlmCategorizationSettings = {
  /** Whether an OpenRouter API key is available to the server process. */
  hasApiKey: boolean;
  /**
   * Effective enablement: an API key is present and the feature was not
   * explicitly turned off. Defaults to enabled when a key is configured.
   */
  enabled: boolean;
  /** Whether transactions are categorized automatically as they are ingested. */
  autoCategorizeOnIngest: boolean;
  model: string;
  embeddingModel: string;
  maxTokens: number;
  /**
   * Opt-in sampling temperature. `undefined` sends no `temperature` at all,
   * which is what the ZDR endpoints for the default judge expect.
   */
  temperature?: number;
  /** Predictions below this confidence are not saved. */
  minConfidence: number;
  nearestTransactionsPerCategory: number;
};

export type LlmCategorizationPreferences = {
  'llm-categorization-enabled'?: boolean | string | null;
  'llm-categorize-on-ingest'?: boolean | string | null;
  'llm-categorization-model'?: string | null;
  'llm-categorization-embedding-model'?: string | null;
  'llm-categorization-temperature'?: number | string | null;
  'llm-categorization-max-tokens'?: number | string | null;
  'llm-categorization-min-confidence'?: number | string | null;
};

/** Preference keys that control the LLM categorization stack. */
export const LLM_CATEGORIZATION_PREF_KEYS = [
  'llm-categorization-enabled',
  'llm-categorize-on-ingest',
  'llm-categorization-model',
  'llm-categorization-embedding-model',
  'llm-categorization-temperature',
  'llm-categorization-max-tokens',
  'llm-categorization-min-confidence',
] as const satisfies readonly (keyof LlmCategorizationPreferences)[];

function parseBooleanPreference(
  value: boolean | string | null | undefined,
  fallback: boolean,
): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') {
      return true;
    }
    if (normalized === 'false') {
      return false;
    }
  }
  return fallback;
}

function parseStringPreference(
  value: string | null | undefined,
  fallback: string,
): string {
  const normalized = typeof value === 'string' ? value.trim() : '';
  return normalized === '' ? fallback : normalized;
}

/**
 * Parse an optional numeric preference. `null`, an empty string and anything
 * out of range all mean "fall back to the default", which is how the settings
 * page clears a value.
 */
function parseNumberPreference(
  value: number | string | null | undefined,
  {
    min,
    max,
    integer = false,
  }: { min: number; max: number; integer?: boolean },
): number | undefined {
  if (value == null) {
    return undefined;
  }

  const text = typeof value === 'string' ? value.trim() : '';
  if (typeof value === 'string' && text === '') {
    return undefined;
  }

  const parsed = typeof value === 'number' ? value : Number(text);
  if (
    !Number.isFinite(parsed) ||
    parsed < min ||
    parsed > max ||
    (integer && !Number.isInteger(parsed))
  ) {
    return undefined;
  }

  return parsed;
}

function parseBoundedNumberPreference(
  value: number | string | null | undefined,
  {
    fallback,
    min,
    max,
    integer = false,
  }: { fallback: number; min: number; max: number; integer?: boolean },
): number {
  return parseNumberPreference(value, { min, max, integer }) ?? fallback;
}

/**
 * Read the OpenRouter API key from the server environment.
 *
 * Never log or return this value: it is only handed to the OpenRouter client.
 */
export function getOpenRouterApiKey(): string {
  // `process` is polyfilled (and empty) in the browser bundle, where the LLM
  // stack runs on the connected Actual server instead of here.
  if (typeof process === 'undefined' || process.env == null) {
    return '';
  }
  const value = process.env[OPENROUTER_API_KEY_ENV_VAR];
  return typeof value === 'string' ? value.trim() : '';
}

/** Whether this process has an OpenRouter key in its own environment. */
export function hasOpenRouterApiKey(): boolean {
  return getOpenRouterApiKey().length > 0;
}

/** The stored LLM categorization preferences, before any resolution. */
export async function readLlmCategorizationPreferences(): Promise<LlmCategorizationPreferences> {
  return (await asyncStorage.multiGet(LLM_CATEGORIZATION_PREF_KEYS)) ?? {};
}

/**
 * Combine stored preferences with the presence of an API key.
 *
 * A missing key always wins over the preference: without credentials there is
 * nothing to call, and reporting `enabled: false` keeps the plugin stack from
 * being registered (and from failing every transaction with an auth error).
 */
export function resolveLlmCategorizationSettings(
  preferences: LlmCategorizationPreferences,
  hasApiKey: boolean,
): LlmCategorizationSettings {
  const enabled = parseBooleanPreference(
    preferences['llm-categorization-enabled'],
    // Default: on whenever the server has credentials for it.
    hasApiKey,
  );

  const settings: LlmCategorizationSettings = {
    hasApiKey,
    enabled: hasApiKey && enabled,
    autoCategorizeOnIngest: parseBooleanPreference(
      preferences['llm-categorize-on-ingest'],
      true,
    ),
    model: parseStringPreference(
      preferences['llm-categorization-model'],
      DEFAULT_LLM_JUDGE_MODEL,
    ),
    embeddingModel: parseStringPreference(
      preferences['llm-categorization-embedding-model'],
      DEFAULT_OPENROUTER_EMBEDDING_MODEL,
    ),
    maxTokens: parseBoundedNumberPreference(
      preferences['llm-categorization-max-tokens'],
      {
        fallback: DEFAULT_LLM_JUDGE_MAX_TOKENS,
        min: 1,
        max: 1_000_000,
        integer: true,
      },
    ),
    minConfidence: parseBoundedNumberPreference(
      preferences['llm-categorization-min-confidence'],
      {
        fallback: DEFAULT_LLM_CATEGORIZATION_MIN_CONFIDENCE,
        min: 0,
        max: 1,
      },
    ),
    nearestTransactionsPerCategory: DEFAULT_NEAREST_TRANSACTIONS_PER_CATEGORY,
  };

  const temperature = parseNumberPreference(
    preferences['llm-categorization-temperature'],
    { min: 0, max: 2 },
  );
  if (temperature !== undefined) {
    settings.temperature = temperature;
  }

  return settings;
}

/**
 * The settings as resolved against a given API-key availability.
 *
 * A host that runs the stack in its own process passes
 * {@link hasOpenRouterApiKey}; a browser passes what its connected server
 * reports, which is the only thing that may cross the wire about the key.
 */
export async function getLlmCategorizationSettingsWith(
  hasApiKey: boolean,
): Promise<LlmCategorizationSettings> {
  return resolveLlmCategorizationSettings(
    await readLlmCategorizationPreferences(),
    hasApiKey,
  );
}

/**
 * Load the LLM categorization settings.
 *
 * This is the answer for a host that runs the stack in its own process — the
 * desktop server and the Node API client, which read the key from the
 * environment. A browser asks its connected server instead; see the platform
 * entry point `provider.ts`.
 */
export async function getLlmCategorizationSettings(): Promise<LlmCategorizationSettings> {
  return getLlmCategorizationSettingsWith(hasOpenRouterApiKey());
}

/**
 * A stable fingerprint of everything that changes the built plugin stack.
 *
 * The provider compares this against the registered stack and rebuilds when it
 * differs, which is how a settings change takes effect without a restart.
 * `autoCategorizeOnIngest` is deliberately excluded: it gates the ingestion
 * hook, not the plugin.
 */
export function getLlmCategorizationSignature(
  settings: LlmCategorizationSettings,
  budgetId: string,
): string {
  return JSON.stringify({
    budgetId,
    enabled: settings.enabled,
    hasApiKey: settings.hasApiKey,
    model: settings.model,
    embeddingModel: settings.embeddingModel,
    maxTokens: settings.maxTokens,
    temperature: settings.temperature ?? null,
    minConfidence: settings.minConfidence,
    nearestTransactionsPerCategory: settings.nearestTransactionsPerCategory,
  });
}
