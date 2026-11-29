import { createApp } from '#server/app';
import { isLlmCategorizationSupported } from '#server/categorization/provider';

import { getLlmCategorizationSettings } from './settings';
import type { LlmCategorizationSettings } from './settings';

export type CategorizationHandlers = {
  'categorization/llm-status': typeof getLlmCategorizationStatus;
};

export const app = createApp<CategorizationHandlers>();

app.method('categorization/llm-status', getLlmCategorizationStatus);

/**
 * The settings as the server resolved them, plus whether this build can run
 * the stack at all.
 *
 * The API key itself is never returned — only whether the server has one, so
 * the settings page can explain why the feature is unavailable.
 */
export type LlmCategorizationStatus = LlmCategorizationSettings & {
  supported: boolean;
};

async function getLlmCategorizationStatus(): Promise<LlmCategorizationStatus> {
  const settings = await getLlmCategorizationSettings();
  return { ...settings, supported: isLlmCategorizationSupported };
}
