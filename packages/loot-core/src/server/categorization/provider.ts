/**
 * Platform entry point for the LLM categorization stack.
 *
 * The stack itself (`openrouter.ts`, `embedding.ts`, `llm-judge.ts`) needs
 * Node's filesystem for the embedding index and an API key from the server
 * environment, so it is only available where loot-core runs on a server: the
 * Electron/desktop server process (`provider.electron.ts`) and the Node API
 * (`provider.api.ts`). This file is the browser build's answer: the feature is
 * reported as unsupported and registering it is a no-op, which keeps
 * `@openrouter/sdk` and the vector store out of the browser bundle.
 */

export type EnsureLlmCategorizationPlugin = () => Promise<boolean>;
export type UnregisterLlmCategorizationPlugin = () => void;

/** Whether this build can run the LLM categorization stack at all. */
export const isLlmCategorizationSupported: boolean = false;

export const ensureLlmCategorizationPlugin: EnsureLlmCategorizationPlugin =
  async () => false;

export const unregisterLlmCategorizationPlugin: UnregisterLlmCategorizationPlugin =
  () => undefined;
