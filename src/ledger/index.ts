import type { AppConfig } from "../config.js";
import type { Pool } from "../db.js";
import type { LedgerStrategy } from "./types.js";
import { OpeningLockStrategy } from "./opening-lock.js";
import { UniquePrevStrategy } from "./unique-prev.js";

export * from "./types.js";
export { OpeningLockStrategy, type OpeningLockOptions } from "./opening-lock.js";
export { UniquePrevStrategy, type UniquePrevOptions } from "./unique-prev.js";

export function createStrategy(pool: Pool, cfg: AppConfig): LedgerStrategy {
  if (cfg.strategy === "opening_lock") {
    return new OpeningLockStrategy(pool, cfg.isolationLevel, {
      maxRetries: cfg.openingMaxRetries,
      enableTiming: cfg.enableTiming,
    });
  }
  return new UniquePrevStrategy(pool, cfg.isolationLevel, {
    maxRetries: cfg.uniquePrevMaxRetries,
    backoffBaseMs: cfg.uniquePrevBaseMs,
    backoffCapMs: cfg.uniquePrevCapMs,
    enableTiming: cfg.enableTiming,
    explicitTx: cfg.uniquePrevExplicitTx,
  });
}
