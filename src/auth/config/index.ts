import { proxyAuthSection } from "./proxy-auth.js";
import type { AuthStrategyConfig } from "./types.js";

export type { AuthStrategyConfig } from "./types.js";
export { proxyAuthSection };

// why: the config keys under `http` the registered strategies own, in registry order; `strategies/index.ts` names the same objects, and `auth.test.ts` holds the two lists equal.
export const authStrategyConfigs: readonly AuthStrategyConfig[] = [proxyAuthSection];
