import { serve } from "@hono/node-server";
import { loadConfig } from "./config.js";
import { createPool } from "./db.js";
import { createStrategy } from "./ledger/index.js";
import { createApp } from "./routes.js";

const cfg = loadConfig();
const pool = createPool(cfg);
const strategy = createStrategy(pool, cfg);

// Fail fast at boot if the genesis row for the active strategy is missing/duplicated.
await strategy.verifyGenesis().catch((err) => {
  console.error(`Startup genesis check failed for strategy "${cfg.strategy}":`, err);
  console.error("Run `pnpm reset` to seed the ledger, then restart.");
  process.exit(1);
});

const app = createApp(strategy, cfg);

serve({ fetch: app.fetch, port: cfg.port, hostname: "127.0.0.1" }, (info) => {
  console.log(
    `ledger server up: strategy=${cfg.strategy} isolation=${cfg.isolationLevel} pool=${cfg.dbPoolSize} timing=${cfg.enableTiming} listening=http://127.0.0.1:${info.port}`,
  );
});
