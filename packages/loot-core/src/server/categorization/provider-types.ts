import type { LlmCategorizationSettings } from './settings';

/**
 * The contract every platform entry point of the LLM categorization stack
 * implements: `provider.ts` for the browser build, `provider.electron.ts` (and
 * its `provider.api.ts` re-export) for the hosts that run loot-core in a Node
 * process.
 *
 * The shape is the part worth pinning down. A caller must be able to ask whether
 * categorization can happen *here*, and whether the process that would do it has
 * an OpenRouter key, without either answer leaking the key — and both answers may
 * take a round trip to find out, which is why they are promises rather than the
 * booleans the stack used to export.
 */

/**
 * Whether this host can run the stack at all: on a desktop or the Node API, the
 * process itself does; in a browser, there has to be a server to ask. Whether
 * that host is configured with an OpenRouter key is the separate answer from
 * {@link GetLlmCategorizationSupport}.
 */
export type IsLlmCategorizationSupported = () => boolean;

/** The settings as the host that would run the stack resolves them. */
export type GetLlmCategorizationSettings =
  () => Promise<LlmCategorizationSettings>;

/**
 * What the host reports about itself: whether it can run the stack, and whether
 * an OpenRouter API key is configured for it. Never the key.
 */
export type GetLlmCategorizationSupport = () => Promise<{
  supported: boolean;
  hasApiKey: boolean;
}>;

/** The settings plus whether this host can run the stack, for the settings page. */
export type LlmCategorizationStatus = LlmCategorizationSettings & {
  supported: boolean;
};

export type GetLlmCategorizationStatus = () => Promise<LlmCategorizationStatus>;

/**
 * Register the default categorization stack for the loaded budget.
 * Resolves to whether categorization is available.
 */
export type EnsureLlmCategorizationPlugin = () => Promise<boolean>;

/** Drop the registration, e.g. when the budget is closed. */
export type UnregisterLlmCategorizationPlugin = () => void;
