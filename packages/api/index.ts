import { init as initLootCore } from '@actual-app/core/server/main';
import type { InitConfig, lib } from '@actual-app/core/server/main';

import { validateNodeVersion } from './validateNodeVersion';

export * from './methods';
export * from './categorization';
export * as utils from './utils';

/** @deprecated Please use return value of `init` instead */
export let internal: typeof lib | null = null;

// The default OpenRouter categorization stack (embeddings + LLM judge) is now
// registered inside loot-core itself, per loaded budget, so the Node API no
// longer builds or owns it. `ACTUAL__OPENROUTER_API_KEY` is still read from
// this process's environment, and the settings are read from the server's
// global store.

export async function init(config: InitConfig = {}) {
  validateNodeVersion();
  internal = await initLootCore(config);
  return internal;
}

export async function shutdown() {
  if (internal) {
    try {
      await internal.send('sync');
    } catch {
      // most likely that no budget is loaded, so the sync failed
    }

    await internal.send('close-budget');
    internal = null;
  }
}
