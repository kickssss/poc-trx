import { writeFile } from "node:fs/promises";
import { loadConfig, parseIsolationLevel, type StrategyName } from "../src/config.js";
import { createPool } from "../src/db.js";
import { OpeningLockStrategy, UniquePrevStrategy, type LedgerError } from "../src/ledger/index.js";

/**
 * Bare Node -> MySQL microbenchmark (no HTTP) to split HTTP overhead from DB cost.
 * Assumes the target table is already seeded (run scripts/reset.ts first).
 * Usage:
 *   tsx scripts/bench-direct-db.ts --strategy opening_lock --isolation "READ COMMITTED" \
 *     --vu 25 --duration 10 --out results/direct-opening-rc-25vu.json
 */
function parseArgs(argv: string[]) {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (key.includes("=")) {
        const [k, v] = key.split("=");
        out[k] = v;
      } else {
        out[key] = argv[++i] ?? "";
      }
    }
  }
  return out;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();
  const strategyName = (args.strategy ?? cfg.strategy) as StrategyName;
  const isolation = parseIsolationLevel(args.isolation ?? cfg.isolationLevel);
  const vu = parseInt(args.vu ?? "10", 10);
  const durationSec = parseInt(args.duration ?? "10", 10);
  const amount = parseInt(args.amount ?? "100", 10);
  const mixed = args.mixed === "true";

  const pool = createPool(cfg);
  const strategy =
    strategyName === "opening_lock"
      ? new OpeningLockStrategy(pool, isolation, { maxRetries: cfg.openingMaxRetries })
      : new UniquePrevStrategy(pool, isolation, {
          maxRetries: cfg.uniquePrevMaxRetries,
          backoffBaseMs: cfg.uniquePrevBaseMs,
          backoffCapMs: cfg.uniquePrevCapMs,
          explicitTx: cfg.uniquePrevExplicitTx,
        });

  const latencies: number[] = [];
  const errorsByCode: Record<string, number> = {};
  let successes = 0;
  let retriesTotal = 0;
  let retriesMax = 0;
  const deadline = Date.now() + durationSec * 1000;

  const worker = async (workerId: number) => {
    let i = 0;
    while (Date.now() < deadline) {
      const type = mixed ? (i + workerId) % 2 === 0 ? "credit" : "debit" : "credit";
      const start = performance.now();
      try {
        const r = await strategy.apply(type, amount);
        latencies.push(performance.now() - start);
        successes++;
        retriesTotal += r.retries;
        if (r.retries > retriesMax) retriesMax = r.retries;
      } catch (err) {
        const code = (err as LedgerError)?.code ?? (err as { code?: string })?.code ?? "UNKNOWN";
        errorsByCode[code] = (errorsByCode[code] ?? 0) + 1;
      }
      i++;
    }
  };

  const t0 = Date.now();
  await Promise.all(Array.from({ length: vu }, (_, i) => worker(i)));
  const elapsedSec = (Date.now() - t0) / 1000;
  await pool.end();

  latencies.sort((a, b) => a - b);
  const summary = {
    kind: "direct-db",
    strategy: strategyName,
    isolation,
    vu,
    duration_sec: Math.round(elapsedSec * 10) / 10,
    mixed,
    amount_cents: amount,
    successes,
    tx_per_sec: Math.round((successes / elapsedSec) * 100) / 100,
    errors_by_code: errorsByCode,
    retries_total: retriesTotal,
    retries_mean: successes ? Math.round((retriesTotal / successes) * 100) / 100 : 0,
    retries_max: retriesMax,
    latency_ms: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      p99: percentile(latencies, 99),
      max: latencies.length ? latencies[latencies.length - 1] : null,
    },
  };
  console.log(JSON.stringify(summary, null, 2));
  if (args.out) {
    await writeFile(args.out, JSON.stringify(summary, null, 2) + "\n");
    console.error(`wrote ${args.out}`);
  }
}

await main();
