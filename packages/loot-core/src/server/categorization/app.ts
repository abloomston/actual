import { createApp } from '#server/app';
import { getLlmCategorizationStatus } from '#server/categorization/provider';

/**
 * The settings as the host that would run the stack resolved them, plus whether
 * it can run it at all.
 *
 * The API key itself is never returned — only whether the host has one, so the
 * settings page can explain why the feature is unavailable. On a desktop or the
 * Node API that host is the process running loot-core; in the web deployment it
 * is the Actual server the budget syncs with.
 */
export type LlmCategorizationStatus = Awaited<
  ReturnType<typeof getLlmCategorizationStatus>
>;

export type CategorizationHandlers = {
  'categorization/llm-status': typeof getLlmCategorizationStatus;
};

export const app = createApp<CategorizationHandlers>();

app.method('categorization/llm-status', getLlmCategorizationStatus);
