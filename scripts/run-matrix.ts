import { execFile, spawn, type ChildProcess } from "node:child_process";
import { appendFile, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { loadConfig, parseIsolationLevel, type IsolationLevel, type StrategyName } from "../src/config.js";
import { createPool, sleep } from "../src/db.js";
import { resetDatabase } from "./reset.js";
import { verifyLedgerTable } from "./verify.js";

const execFileP = promisify(execFile);
const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

const SCENARIO_FILES: Record<string, string> = {
  s1: "load/s1-credit-ramp.js",
  s2: "load/s2-mixed-50-50.js",
  s3: "load/s3-debit-race.js",
  s4: "load/s4-read-write.js",
};
const SCENARIO_BALANCE: Record<string, number> = {
  s1: 0,
  s2: 100_000_000,
  s3: 10_000,
  s4: 100_000_000,
};
const STRATEGY_TABLE: Record<StrategyName, "ledger_opening" | "ledger_unique_prev"> = {
  opening_lock: "ledger_opening",
  unique_prev: "ledger_unique_prev",
};

function envList(name: string, fallback: string[]): string[] {
  const raw = process.env[name];
  if (!raw) return fallback;
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

interface Cell {
  durability: "strict" | "relaxed";
  scenario: string;
  strategy: StrategyName;
  isolation: IsolationLevel;
  vu: number;
  repeats: number;
}

function buildCells(): Cell[] {
  const scenarios = envList("SCENARIOS", ["s1", "s2"]).map((s) => s.toLowerCase());
  const strategies = envList("STRATEGIES", ["opening_lock", "unique_prev"]) as StrategyName[];
  const isolations = envList("ISOLATIONS", ["READ COMMITTED", "REPEATABLE READ"]).map((s) =>
    parseIsolationLevel(s),
  );
  const vus = envList("VUS_LIST", ["1", "10", "25", "50", "100", "200"]).map((s) => parseInt(s, 10));
  const heroVus = [1, 25, 100];
  const repeatPrimary = process.env.REPEAT_PRIMARY !== "0";

  const cells: Cell[] = [];
  // Strict: full matrix over the selected scenarios.
  for (const scenario of scenarios)
    for (const strategy of strategies)
      for (const isolation of isolations)
        for (const vu of vus) {
          const isPrimary =
            repeatPrimary && isolation === "READ COMMITTED" && heroVus.includes(vu) && (scenario === "s1" || scenario === "s2");
          cells.push({ durability: "strict", scenario, strategy, isolation, vu, repeats: isPrimary ? 3 : 1 });
        }
  // Relaxed: subset (RC, hero VUs) to isolate fsync vs lock/retry cost.
  if (process.env.RUN_RELAXED !== "0") {
    for (const scenario of scenarios)
      for (const strategy of strategies)
        for (const vu of [1, 25, 100]) {
          if (!vus.includes(vu) && process.env.VUS_LIST) continue;
          cells.push({ durability: "relaxed", scenario, strategy, isolation: "READ COMMITTED", vu, repeats: 1 });
        }
  }
  const onlyDurability = process.env.ONLY_DURABILITY;
  return onlyDurability ? cells.filter((c) => c.durability === onlyDurability) : cells;
}

async function sh(cmd: string, args: string[], env: Record<string, string> = {}): Promise<{ stdout: string; stderr: string }> {
  return execFileP(cmd, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
}

async function waitHealthy(timeoutSec = 120): Promise<void> {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    try {
      const { stdout } = await sh("docker", ["inspect", "-f", "{{.State.Health.Status}}", "poc-trx-mysql"]);
      if (stdout.trim() === "healthy") return;
    } catch {
      /* container not created yet */
    }
    await sleep(2000);
  }
  throw new Error("MySQL did not become healthy in time");
}

async function assertDurabilityVars(month: "strict" | "relaxed"): Promise<void> {
  const expected = month === "strict" ? { flush: "1", sync: "1" } : { flush: "2", sync: "0" };
  const { stdout } = await sh("docker", [
    "exec", "poc-trx-mysql", "mysql", "-uroot", "-proot_pw", "-N", "-e",
    "SELECT @@innodb_flush_log_at_trx_commit, @@sync_binlog;",
  ]);
  const [flush, sync] = stdout.trim().split(/\s+/);
  if (flush !== expected.flush || sync !== expected.sync) {
    throw new Error(`durability vars mismatch for ${month}: flush=${flush} sync=${sync}, expected ${expected.flush}/${expected.sync}`);
  }
}

async function recreateMysql(durability: "strict" | "relaxed"): Promise<void> {
  console.log(`[runner] recreating MySQL with ${durability} profile...`);
  await sh("docker", ["compose", "up", "-d", "--force-recreate", "mysql"], {
    MYSQL_CNF: `./mysql/${durability}.cnf`,
  });
  await waitHealthy();
  await assertDurabilityVars(durability);
  console.log(`[runner] MySQL healthy (${durability})`);
}

async function hasLocalK6(): Promise<boolean> {
  try {
    await sh("which", ["k6"]);
    return true;
  } catch {
    return false;
  }
}

async function runK6(scriptRel: string, envVars: Record<string, string>, summaryOutHostPath: string | null): Promise<void> {
  const useLocal = await hasLocalK6();
  const envArgs = Object.entries(envVars).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  const summaryArgs = summaryOutHostPath
    ? ["--summary-export", useLocal ? summaryOutHostPath : `/work/${summaryOutHostPath.replace(ROOT + "/", "")}`]
    : [];
  const trendStatsArg = "--summary-trend-stats=avg,min,med,max,p(90),p(95),p(99)";
  if (useLocal) {
    await sh("k6", ["run", trendStatsArg, ...summaryArgs, ...envArgs, scriptRel]);
  } else {
    // The grafana/k6 container user cannot write to a default 0755 host dir:
    // make results/ world-writable and pre-create the summary file world-writable.
    const resultsDir = `${ROOT}/results`;
    await mkdir(resultsDir, { recursive: true });
    await chmod(resultsDir, 0o777).catch(() => {});
    if (summaryOutHostPath) {
      await writeFile(summaryOutHostPath, "").catch(() => {});
      await chmod(summaryOutHostPath, 0o666).catch(() => {});
    }
    await sh("docker", [
      "run", "--rm", "--network", "host",
      "-v", `${ROOT}:/work`, "-w", "/work",
      "grafana/k6", "run", trendStatsArg, ...summaryArgs, ...envArgs, scriptRel,
    ]);
  }
}

async function lockCounters(pool: ReturnType<typeof createPool>): Promise<Record<string, number>> {
  const [rows]: any[] = await pool.query(
    "SHOW GLOBAL STATUS LIKE 'Innodb_row_lock%'",
  );
  const out: Record<string, number> = {};
  for (const r of rows) out[String(r.Variable_name)] = Number(r.Value);
  return out;
}

function diffCounters(before: Record<string, number>, after: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of Object.keys(after)) out[k] = (after[k] ?? 0) - (before[k] ?? 0);
  return out;
}

// k6 v1 summary-export nests values under .values; k6 v2 flattens them. Support both.
function metricCount(summary: any, name: string): number {
  const m = summary?.metrics?.[name];
  return Number(m?.values?.count ?? m?.count ?? 0);
}
function trendPct(summary: any, name: string, key: string): number | null {
  const m = summary?.metrics?.[name];
  let v = m?.values?.[key] ?? m?.[key];
  if (v === undefined && key === "p(50)") v = m?.values?.med ?? m?.med;
  return typeof v === "number" ? Math.round(v * 100) / 100 : null;
}

interface RunningServer {
  proc: ChildProcess;
  pid: number;
}

async function startServer(envVars: Record<string, string>, logPath: string): Promise<RunningServer> {
  const logHandle = await import("node:fs").then((fs) => fs.openSync(logPath, "w"));
  const proc = spawn("pnpm", ["start"], {
    cwd: ROOT,
    env: { ...process.env, ...envVars },
    detached: true, // own process group so we can kill pnpm -> tsx -> node together
    stdio: ["ignore", logHandle, logHandle],
  });
  if (!proc.pid) throw new Error("failed to spawn server");
  return { proc, pid: proc.pid };
}

async function stopServer(server: RunningServer): Promise<void> {
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    try {
      server.proc.kill("SIGTERM");
    } catch {
      /* already gone */
    }
  }
  await sleep(800);
  try {
    process.kill(-server.pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}

async function waitForHealth(baseUrl: string, expectStrategy: string, expectIsolation: string, timeoutSec = 60): Promise<void> {
  const deadline = Date.now() + timeoutSec * 1000;
  let lastErr = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      const body: any = await res.json().catch(() => ({}));
      if (res.ok && body.ok === true && body.strategy === expectStrategy && body.isolation === expectIsolation) {
        return;
      }
      lastErr = `status=${res.status} body=${JSON.stringify(body)}`;
    } catch (e) {
      lastErr = String(e);
    }
    await sleep(1000);
  }
  throw new Error(`server did not become healthy (${expectStrategy}/${expectIsolation}): ${lastErr}`);
}

async function main() {
  const cfg = loadConfig();
  const port = parseInt(process.env.PORT ?? "3000", 10);
  const baseUrl = process.env.BASE_URL ?? `http://127.0.0.1:${port}`;
  const steadySec = parseInt(process.env.STEADY_SECONDS ?? "30", 10);
  const heroSteadySec = parseInt(process.env.HERO_STEADY_SECONDS ?? "60", 10);
  const warmupSec = parseInt(process.env.WARMUP_SECONDS ?? "10", 10);
  const heroVus = [1, 25, 100];

  const resultsDir = `${ROOT}/results`;
  await mkdir(resultsDir, { recursive: true });
  const cellsPath = `${resultsDir}/cells.jsonl`;

  const cells = buildCells();
  console.log(`[runner] ${cells.length} cells (${cells.reduce((n, c) => n + c.repeats, 0)} runs) planned`);

  const pool = createPool({ ...cfg, dbPoolSize: 5 });
  let server: RunningServer | null = null;
  const cellResults: any[] = [];

  try {
    // Group by durability so MySQL is recreated once per profile.
    for (const durability of ["strict", "relaxed"] as const) {
      const durCells = cells.filter((c) => c.durability === durability);
      if (durCells.length === 0) continue;
      await recreateMysql(durability);

      for (const cell of durCells) {
        const table = STRATEGY_TABLE[cell.strategy];
        const initialBalance = SCENARIO_BALANCE[cell.scenario] ?? 0;
        const script = SCENARIO_FILES[cell.scenario];
        if (!script) throw new Error(`unknown scenario ${cell.scenario}`);

        for (let repeat = 1; repeat <= cell.repeats; repeat++) {
          const cellId = `${cell.durability}-${cell.scenario}-${cell.strategy}-${cell.isolation.replace(/ /g, "")}-vu${cell.vu}-r${repeat}`;
          console.log(`[runner] cell ${cellId} ...`);

          // 1. Stop stale server, clean & seed.
          if (server) {
            await stopServer(server);
            server = null;
          }
          await resetDatabase(pool, initialBalance);

          // 2. Start server for this cell and health-check.
          const logPath = `${resultsDir}/${cellId}-server.log`;
          server = await startServer(
            {
              LEDGER_STRATEGY: cell.strategy,
              DB_ISOLATION_LEVEL: cell.isolation,
              DB_POOL_SIZE: "250",
              ENABLE_TIMING: "false",
              PORT: String(port),
            },
            logPath,
          );
          await waitForHealth(baseUrl, cell.strategy, cell.isolation);

          // 3. Warmup, then RE-seed so the measured window starts from a clean 1-row state.
          await runK6(script, { BASE_URL: baseUrl, VUS: String(Math.min(cell.vu, 25)), DURATION: `${warmupSec}s` }, null);
          await resetDatabase(pool, initialBalance);

          // 4. Baseline InnoDB lock counters, steady run.
          const before = await lockCounters(pool);
          const steady = heroVus.includes(cell.vu) && process.env.HERO_STEADY_SECONDS === undefined
            ? heroSteadySec
            : heroVus.includes(cell.vu)
              ? heroSteadySec
              : steadySec;
          const summaryRel = `results/${cellId}.json`;
          await runK6(
            script,
            { BASE_URL: baseUrl, VUS: String(cell.vu), DURATION: `${steady}s` },
            `${ROOT}/${summaryRel}`,
          );
          const after = await lockCounters(pool);

          // 5. Verify invariants; fail the cell on any violation.
          const summary = JSON.parse(await readFile(`${ROOT}/${summaryRel}`, "utf8"));
          const writes201 = metricCount(summary, "ledger_writes_201");
          const reads200 = metricCount(summary, "ledger_reads_200");
          const report = await verifyLedgerTable(pool, table);
          const committed = report.rows - 1;
          const delta = committed - writes201;
          if (delta < 0) {
            throw new Error(`cell ${cellId}: counted ${writes201} writes but DB has only ${committed} committed rows (lost writes)`);
          }
          // delta > 0 = timed-out-after-commit requests; recorded, not fatal.

          const result = {
            cell: cellId,
            durability: cell.durability,
            scenario: cell.scenario,
            strategy: cell.strategy,
            isolation: cell.isolation,
            vu: cell.vu,
            repeat,
            steady_seconds: steady,
            writes_201: writes201,
            reads_200: reads200,
            retries_total: metricCount(summary, "ledger_retries_total"),
            tx_per_sec_201: Math.round((writes201 / steady) * 100) / 100,
            timeout_delta: delta,
            latency_201_ms: {
              p50: trendPct(summary, "ledger_latency_201", "p(50)"),
              p95: trendPct(summary, "ledger_latency_201", "p(95)"),
              p99: trendPct(summary, "ledger_latency_201", "p(99)"),
              max: trendPct(summary, "ledger_latency_201", "max"),
            },
            latency_409_ms: {
              p50: trendPct(summary, "ledger_latency_409", "p(50)"),
              p95: trendPct(summary, "ledger_latency_409", "p(95)"),
              p99: trendPct(summary, "ledger_latency_409", "p(99)"),
            },
            latency_503_ms: {
              p50: trendPct(summary, "ledger_latency_503", "p(50)"),
              p95: trendPct(summary, "ledger_latency_503", "p(95)"),
              p99: trendPct(summary, "ledger_latency_503", "p(99)"),
            },
            latency_read_ms: {
              p50: trendPct(summary, "ledger_latency_read_200", "p(50)"),
              p95: trendPct(summary, "ledger_latency_read_200", "p(95)"),
              p99: trendPct(summary, "ledger_latency_read_200", "p(99)"),
            },
            lock_counter_delta: diffCounters(before, after),
            verify: report,
            config: {
              unique_prev_max_retries: cfg.uniquePrevMaxRetries,
              opening_max_retries: cfg.openingMaxRetries,
            },
          };
          cellResults.push(result);
          await appendFile(cellsPath, JSON.stringify(result) + "\n");
          console.log(
            `[runner] PASS ${cellId}: writes201=${writes201} tx/s=${result.tx_per_sec_201} timeout_delta=${delta}`,
          );

          await stopServer(server);
          server = null;
        }
      }
    }
  } finally {
    if (server) await stopServer(server);
    await pool.end();
  }

  console.log(`[runner] done: ${cellResults.length} runs, results in ${resultsDir}/cells.jsonl`);
  await writeFile(`${resultsDir}/cells-summary.json`, JSON.stringify(cellResults, null, 2) + "\n");
}

await main();
