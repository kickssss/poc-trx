export type IsolationLevel = "READ COMMITTED" | "REPEATABLE READ";
export type StrategyName = "opening_lock" | "unique_prev";

export interface AppConfig {
  port: number;
  enableTiming: boolean;
  strategy: StrategyName;
  dbHost: string;
  dbPort: number;
  dbUser: string;
  dbPassword: string;
  dbName: string;
  dbPoolSize: number;
  isolationLevel: IsolationLevel;
  openingMaxRetries: number;
  uniquePrevMaxRetries: number;
  uniquePrevBaseMs: number;
  uniquePrevCapMs: number;
  uniquePrevExplicitTx: boolean;
}

function parseIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error(`${name} must be an integer, got "${raw}"`);
  return n;
}

function parseBoolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${name} must be "true" or "false", got "${raw}"`);
}

export function parseIsolationLevel(raw: string | undefined): IsolationLevel {
  const v = (raw ?? "READ COMMITTED").trim().toUpperCase();
  if (v === "READ COMMITTED" || v === "REPEATABLE READ") return v;
  throw new Error(`DB_ISOLATION_LEVEL must be "READ COMMITTED" or "REPEATABLE READ", got "${raw}"`);
}

export function loadConfig(): AppConfig {
  const strategyRaw = process.env.LEDGER_STRATEGY ?? "opening_lock";
  if (strategyRaw !== "opening_lock" && strategyRaw !== "unique_prev") {
    throw new Error(`LEDGER_STRATEGY must be "opening_lock" or "unique_prev", got "${strategyRaw}"`);
  }
  return {
    port: parseIntEnv("PORT", 3000),
    enableTiming: parseBoolEnv("ENABLE_TIMING", false),
    strategy: strategyRaw,
    dbHost: process.env.DB_HOST ?? "127.0.0.1",
    dbPort: parseIntEnv("DB_PORT", 3307),
    dbUser: process.env.DB_USER ?? "ledger",
    dbPassword: process.env.DB_PASSWORD ?? "ledger_pw",
    dbName: process.env.DB_NAME ?? "ledger_poc",
    dbPoolSize: parseIntEnv("DB_POOL_SIZE", 250),
    isolationLevel: parseIsolationLevel(process.env.DB_ISOLATION_LEVEL),
    openingMaxRetries: parseIntEnv("OPENING_MAX_RETRIES", 5),
    uniquePrevMaxRetries: parseIntEnv("UNIQUE_PREV_MAX_RETRIES", 40),
    uniquePrevBaseMs: parseIntEnv("UNIQUE_PREV_BASE_MS", 2),
    uniquePrevCapMs: parseIntEnv("UNIQUE_PREV_CAP_MS", 50),
    uniquePrevExplicitTx: parseBoolEnv("UNIQUE_PREV_EXPLICIT_TX", false),
  };
}
