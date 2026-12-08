# PRD: MySQL Single-Table Accounting Ledger — Transaction & Locking Benchmark POC

**Status:** Draft for approval  
**Workspace:** `/home/kuldeep/code/tmp/poc-trx`  
**Owner:** Engineering  
**Date:** 2026-12-09  

---

## 1. Problem Statement & Objective

Measure the real throughput, latency, retry behavior, and data-consistency guarantees of a **single-table MySQL accounting ledger** (no separate `wallets` table; current balance is derived from the latest ledger row) served over a lightweight HTTP API (Hono).

Specifically, compare **two concurrency-control patterns** head-to-head under identical workloads, isolation levels, and durability settings:

1. **Pattern A — `opening_lock` (Pessimistic):** Serialize writers by taking an InnoDB row lock (`FOR UPDATE`) on the fixed genesis row via `WHERE entry_type = 'opening' ORDER BY id ASC LIMIT 1 FOR UPDATE` (backed by `(entry_type, id)` index — never hardcoding `id = 1`), then reading the latest row and inserting the next entry inside one transaction.
2. **Pattern B — `unique_prev` (Optimistic):** Avoid pessimistic row locks by chaining every entry to its predecessor via a `UNIQUE(prev_id)` index. Concurrent writers race to `INSERT`; MySQL rejects losers with `ER_DUP_ENTRY (1062)`, and the application retries with a fresh read and jittered backoff.

**Non-negotiable invariant:** Zero lost updates, zero broken balance chains, zero negative balances (no overdraft), proven by deterministic concurrency tests and post-run verification scripts before trusting any benchmark number.

---

## 2. Scope

### In Scope (v1)
- Single global ledger balance (no `wallet_id`, no separate `wallets` table).
- Integer minor units (`BIGINT` cents; positive amounts only).
- Strict no-overdraft rule (`balance_after_cents >= 0`).
- Hono HTTP API (TypeScript, `@hono/node-server`, raw `mysql2/promise` SQL — no ORM, Zod validation).
- Both strategies (`opening_lock` and `unique_prev`) implemented behind a common interface on dedicated tables so neither pays for the other's unused index.
- Local Docker Compose MySQL 8.4 with **strict** and **relaxed** durability profiles.
- Deterministic locking-proof tests (reproducing naive failure modes + proving both patterns hold).
- Automated k6 load test suite (native `k6` or `grafana/k6` Docker container) + direct DB-only microbenchmark (bypassing HTTP) + post-run invariant verifier (`scripts/verify.ts`).
- Structured benchmark report in `RESULTS.md`.

### Out of Scope (v1)
- Multi-wallet (`wallet_id`), multi-currency, or `DECIMAL` arithmetic.
- Authentication / authorization / TLS (localhost POC only).
- Idempotency keys (`Idempotency-Key` header — deferred so pure transaction cost is isolated).
- Horizontal sharding, sub-wallet striping, queue-based batching, or non-MySQL engines.

---

## 3. Environment & Tech Stack

Verified on host:
- **Runtime:** Node.js `v26.14.0`, `pnpm`
- **Container Engine:** Docker `29.10.1` (Docker Compose v2)
- **Database:** MySQL `8.4` (`mysql:8.4`)
- **HTTP Framework:** `hono` + `@hono/node-server`
- **DB Driver:** `mysql2/promise` (raw SQL, explicit connection & transaction management)
- **Validation:** `zod`
- **Tests:** `vitest`
- **Load Generator:** `k6` (auto-detects local `k6`, falls back to `docker run --rm --network host grafana/k6`)

---

## 4. Data Model

Each strategy uses its own single table so Pattern A does not pay secondary-index maintenance overhead for `prev_id`, and Pattern B's `UNIQUE(prev_id)` index cost is measured honestly. Caveat: each pattern then pays for only one secondary index, while a combined single schema would pay for both — absolute costs are therefore understated versus a combined table; the Pattern A vs Pattern B comparison remains valid.

### 4.1 Pattern A Table: `ledger_opening`

```sql
CREATE TABLE ledger_opening (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  entry_type          ENUM('opening', 'credit', 'debit') NOT NULL,
  amount_cents        BIGINT UNSIGNED NOT NULL DEFAULT 0,
  balance_after_cents BIGINT NOT NULL,
  created_at          DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  KEY idx_opening_entry_type_id (entry_type, id),
  CONSTRAINT chk_opening_balance_nonneg CHECK (balance_after_cents >= 0),
  CONSTRAINT chk_opening_amount_rule CHECK (
    (entry_type = 'opening' AND amount_cents = 0) OR
    (entry_type IN ('credit', 'debit') AND amount_cents > 0)
  )
) ENGINE=InnoDB;
```

- **Genesis row (mandatory seed, no hardcoded `id`):** `INSERT INTO ledger_opening (entry_type, amount_cents, balance_after_cents) VALUES ('opening', 0, <initial_balance_cents>);`
- **Indexes:** `PRIMARY (id)` + `KEY idx_opening_entry_type_id (entry_type, id)`. The secondary index is required so `WHERE entry_type = 'opening' ORDER BY id ASC LIMIT 1 FOR UPDATE` hits a single index entry instead of full-table scanning and locking every row. Because `'opening'` is enum position `1` (before `'credit'` = `2`, `'debit'` = `3`), locking `(opening, id)` never overlaps the insert ranges of `'credit'`/`'debit'` rows in `REPEATABLE READ`.

### 4.2 Pattern B Table: `ledger_unique_prev`

```sql
CREATE TABLE ledger_unique_prev (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  prev_id             BIGINT UNSIGNED NOT NULL,
  entry_type          ENUM('opening', 'credit', 'debit') NOT NULL,
  amount_cents        BIGINT UNSIGNED NOT NULL DEFAULT 0,
  balance_after_cents BIGINT NOT NULL,
  created_at          DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  UNIQUE KEY uq_prev_id (prev_id),
  CONSTRAINT chk_unique_prev_balance_nonneg CHECK (balance_after_cents >= 0),
  CONSTRAINT chk_unique_prev_amount_rule CHECK (
    (entry_type = 'opening' AND prev_id = 0 AND amount_cents = 0) OR
    (entry_type IN ('credit', 'debit') AND prev_id > 0 AND amount_cents > 0)
  )
) ENGINE=InnoDB;
```

- **Genesis row (mandatory seed, no hardcoded `id`):** `INSERT INTO ledger_unique_prev (prev_id, entry_type, amount_cents, balance_after_cents) VALUES (0, 'opening', 0, <initial_balance_cents>);`
- **Why `prev_id = 0` (`NOT NULL UNIQUE`) instead of `NULL`:** MySQL `UNIQUE` allows multiple `NULL`s; `prev_id = 0` enforces at most one genesis row at the schema level and guarantees every ledger entry belongs to a single unbroken linked chain (`0 ← opening_id ← id_2 ← id_3 ← ...`).
- **Expected `AUTO_INCREMENT` behavior:** Under `innodb_autoinc_lock_mode = 2` (MySQL 8 default), colliding `INSERT`s that fail `1062` consume `id` values. Gaps in `id` are expected and valid; `child.id > parent.id` still holds strictly, so `ORDER BY id DESC LIMIT 1` always returns the unique chain head.

---

## 5. Transaction & Concurrency Designs

### 5.1 Shared Pre-Checks
Before touching a DB connection:
1. Parse and validate request body via Zod: `amount_cents` must be a safe positive integer (`1 <= amount_cents <= Number.MAX_SAFE_INTEGER`). A safe amount alone is not enough: every computed `balance_after_cents` must also satisfy `Number.isSafeInteger(balance_after_cents)` (enforced in app code, backstopped by a schema `CHECK (balance_after_cents <= 9007199254740991)`), because mysql2 returns `BIGINT` as a JS `number` by default and integer precision is lost beyond 2^53−1. Exceeding the cap returns `400` (`BALANCE_LIMIT_EXCEEDED`) with no entry written.
2. Reject invalid payloads with `400 Bad Request`.
3. Startup check verifies **exactly one** row with `entry_type = 'opening'` exists in the active strategy's table (no hardcoded `id`); fail fast if missing or duplicated.

### 5.2 Pattern A: `opening_lock` (Pessimistic)

All statements run on **one pooled connection** inside an explicit transaction:

1. `conn = await pool.getConnection()`
2. `SET TRANSACTION ISOLATION LEVEL <configured>` (set once per connection on pool connect/init to avoid extra round-trip per request)
3. `START TRANSACTION`
4. **Lock gate:** `SELECT id FROM ledger_opening WHERE entry_type = 'opening' ORDER BY id ASC LIMIT 1 FOR UPDATE`  
   *Serializes all writers on the fixed non-moving opening row via `idx_opening_entry_type_id`. Holds zero tail gap locks while queued.*
5. **Read latest head (plain consistent read):** `SELECT id, balance_after_cents FROM ledger_opening ORDER BY id DESC LIMIT 1`  
   *Plain is deliberate and cheaper than a second `FOR UPDATE`: step 4 already holds the gate, so no other writer can insert a new head, and this first consistent read establishes the transaction snapshot after gate acquisition — it sees the true latest committed balance in both `READ COMMITTED` and `REPEATABLE READ`. (This relies on the API being the only write path; a bypassing writer voids the guarantee. If that assumption is ever dropped, step 5 must become a locking read.)*
6. **Validate & compute:**
   - Credit: `nextBalance = currentBalance + amountCents`
   - Debit: if `currentBalance < amountCents` → `ROLLBACK`, release connection, return `409 Conflict` (`INSUFFICIENT_FUNDS`). Else `nextBalance = currentBalance - amountCents`.
7. **Append:** `INSERT INTO ledger_opening (entry_type, amount_cents, balance_after_cents) VALUES (?, ?, ?)`
8. `COMMIT`, release connection in `finally`.

**Error & retry handling (Pattern A):**
- Any error after `START TRANSACTION` executes `ROLLBACK` before releasing connection.
- On deadlock (`1213`) or lock-wait timeout (`1205`): rollback, **release the connection**, back off, then retry from step 2 on a fresh connection (bounded: `MAX_RETRIES=5`, exponential backoff `10ms` base + full jitter, cap `200ms`). Never sleep while holding a pooled connection or a lock. The successful response reports `retries` = attempts used.
- If retries exhausted → `503 Service Unavailable` (`LOCK_CONTENTION_TIMEOUT`).

### 5.3 Pattern B: `unique_prev` (Optimistic)

Optimistic read-then-conditional-insert using a single atomic autocommit `INSERT` per attempt (minimizes lock-hold window to pure InnoDB execution — no client round-trip while holding an uncommitted unique-key lock):

1. Loop `attempt = 0 .. MAX_RETRIES` (default `MAX_RETRIES=40`, tunable via env):
2. Acquire **one pooled connection per attempt**, used for that attempt's `SELECT` + `INSERT` (acquire overhead counted once per attempt), and **release it before any backoff sleep** — sleeping while holding a connection starves the pool under high VU counts.
3. **Read latest head (plain non-locking read):**  
   `SELECT id, balance_after_cents FROM ledger_unique_prev ORDER BY id DESC LIMIT 1`
4. **Validate & compute:**
   - Credit: `nextBalance = currentBalance + amountCents`
   - Debit: if `currentBalance < amountCents` → immediately return `409 Conflict` (`INSUFFICIENT_FUNDS`). No insert attempted.
5. **Conditional append (atomic single-statement transaction):**  
   `INSERT INTO ledger_unique_prev (prev_id, entry_type, amount_cents, balance_after_cents) VALUES (?, ?, ?, ?)`
   - **Success:** return `201 Created` with new `id`, `prev_id`, `balance_after_cents`, and `retries: attempt`.
   - **Collision (`1062` `ER_DUP_ENTRY` on `uq_prev_id`) or deadlock (`1213`) or lock timeout (`1205`):**  
     Sleep `random(0, min(CAP_MS, BASE_MS * 2^attempt))` (full jitter; defaults `BASE_MS=2`, `CAP_MS=50`) and continue loop from step 3.
   - **Other DB error:** propagate as `500 Internal Server Error`.
6. If `attempt > MAX_RETRIES` → return `503 Service Unavailable` (`OPTIMISTIC_RETRY_EXHAUSTED`).

> **Note for benchmark interpretation:** Pattern B also has an optional env toggle `UNIQUE_PREV_EXPLICIT_TX=true|false` (default `false`). Default `false` represents Pattern B's true single-table best case (autocommit atomic `INSERT`); `true` wraps `SELECT` + `INSERT` in `START TRANSACTION ... COMMIT` to show what happens when a second statement (e.g. outbox table) forces a multi-statement transaction. In explicit mode **every retry must `ROLLBACK` and start a brand-new transaction**: under `REPEATABLE READ` the snapshot is fixed at the first consistent read, so retrying `SELECT` inside the same transaction would re-read the stale head and collide on `1062` until exhaustion. Explicit mode is a diagnostic toggle only — it is not part of the §9.2 matrix.
>
> **Debit-rejection semantics (Pattern B):** the funds check runs on the plain read before inserting, so a debit can return a spurious `409` if a credit commits between the `SELECT` and the response. Overdraft is still impossible (a stale-balance debit collides on `prev_id` and re-checks on retry), but Pattern B `409`s are not linearizable the way Pattern A's lock-then-check `409`s are. Correctness tests must compute the expected final balance from actual `201` responses, not from all requests sent.

### 5.4 Mathematical Invariants (Both Patterns)

For every ledger table after any workload:
1. **No negative balance:** `MIN(balance_after_cents) >= 0`.
2. **Exact sum:** `last_row.balance_after_cents === opening_balance + SUM(credit.amount_cents) - SUM(debit.amount_cents)`.
3. **Continuous balance chain (`ORDER BY id ASC`):** for every row `i >= 1`,  
   `row[i].balance_after_cents === row[i-1].balance_after_cents + (credit ? +amount : -amount)`.
4. **Linked-list integrity (`ledger_unique_prev` only):** for every row `i >= 1`,  
   `row[i].prev_id === row[i-1].id` (zero forks, zero skipped heads).
5. **HTTP accounting (soft check):** `count(HTTP 201 responses from k6)` should equal `(total_rows - 1)`. A request that times out at the k6 client after the server committed produces a row with no counted `201`, so a small positive delta (`rows - 1 - 201s === timed-out-after-commit count`) is reported as a warning, not an invariant failure. The DB sum/chain checks (1–4) are the primary gate.

---

## 6. HTTP API Specification

Server selects active strategy via `LEDGER_STRATEGY=opening_lock|unique_prev` so k6 scripts are 100% identical across strategies.

| Method & Path | Request Body / Query | Success Response | Error Responses |
|---|---|---|---|
| `POST /credit` | `{ "amount_cents": 500 }` | `201` `{ id, entry_type, amount_cents, balance_after_cents, retries, timing_ms? }` | `400`, `503`, `500` |
| `POST /debit` | `{ "amount_cents": 300 }` | `201` `{ id, entry_type, amount_cents, balance_after_cents, retries, timing_ms? }` | `400`, `409`, `503`, `500` |
| `GET /balance` | — | `200` `{ id, balance_after_cents, strategy }` | `500` |
| `GET /ledger` | `?limit=50&offset=0` (max limit 500) | `200` `{ entries: [...], strategy }` (newest first) | `400`, `500` |
| `GET /health` | — | `200` `{ ok: true, strategy, isolation, pool_size, genesis_ok: true }` | `503` |

### Toggleable Per-Request Timing (`ENABLE_TIMING=true|false`, default `false`)
When enabled (diagnostic runs only — kept `false` during pure throughput benchmarks to avoid overhead):
- **Pattern A breakdown (`timing_ms`):** `pool_acquire`, `lock_wait` (step 4), `read_head` (step 5), `insert` (step 7), `commit` (step 8), `total`.
- **Pattern B breakdown (`timing_ms`):** `attempts`, `backoff_sleep_total`, `db_select_total`, `db_insert_total`, `total`.

---

## 7. MySQL Configuration & Durability Profiles

Docker Compose (`mysql:8.4`) with two explicit configs:

| Parameter | Strict Durable (`strict`) — Primary | Relaxed (`relaxed`) — Comparison |
|---|---|---|
| `innodb_flush_log_at_trx_commit` | `1` (fsync every commit) | `2` (OS buffer, flush ~1/s) |
| `sync_binlog` | `1` (fsync binlog every commit) | `0` (OS buffer) |
| `innodb_lock_wait_timeout` | `10` seconds | `10` seconds |
| `innodb_buffer_pool_size` | `512M` | `512M` |
| `max_connections` | `500` | `500` |

**Connection pool rule:** `DB_POOL_SIZE` must be `>= max(VUs)` (set `DB_POOL_SIZE=250` for all runs up to 200 VUs) so Node pool queueing is never mistaken for MySQL lock wait.

**Switching profiles:** `strict`/`relaxed` are MySQL config files, so switching durability means recreating the MySQL container (`docker compose up -d --force-recreate mysql`). The benchmark runner must group cells by durability profile (all strict cells, then recreate, then relaxed cells) and assert `SHOW VARIABLES` for `innodb_flush_log_at_trx_commit` / `sync_binlog` at cell start.

---

## 8. Correctness & Locking-Proof Test Suite (Gate Before Benchmarking)

All tests run against the real MySQL 8.4 Docker container via Vitest (`pnpm test`). **No benchmark runs until every test is green.**

**Test-only retry configuration:** correctness tests instantiate Pattern B with a much higher retry budget (e.g. `maxRetries=500`) than the benchmark default (`40`), so exact-count assertions cannot flake with `503` retry exhaustion. Benchmark cells always use the documented benchmark defaults, and the config used per cell is recorded in `RESULTS.md`.

**Deterministic-proof synchronization:** forced interleavings must not use fixed sleeps. The test starts the blocking query as an un-awaited promise, then polls `performance_schema.data_locks` (`LOCK_STATUS = 'WAITING'`) until the expected lock wait is observed before releasing the holder. This keeps the proofs stable on loaded hosts.

### 8.1 Deterministic Locking Proofs (3-connection forced interleaving)
1. **Proof — Naive latest-row lock breaks in `READ COMMITTED`:** Pause B waiting on row `42`, A inserts `43` & commits, B resumes → asserts balance chain breaks (documents the bug).
2. **Proof — Naive latest-row lock deadlocks in `REPEATABLE READ`:** A & B both lock latest row, A inserts → asserts MySQL throws `1213` (documents the gap-lock deadlock).
3. **Proof — 2-step moving-head lock breaks with 3 writers in `READ COMMITTED`:** A commits `43`, B wakes on `42`, C locks `43`, B blocks on `43` in step 2, C commits `44`, B resumes → asserts chain breaks.
4. **Proof — `opening_lock` holds (3 writers, RC & RR):** Forced interleaving on `WHERE entry_type = 'opening' ORDER BY id ASC LIMIT 1 FOR UPDATE` (including when opening row has a non-1 `id`, e.g., after `AUTO_INCREMENT = 100`) → exact final balance, 0 deadlocks.
5. **Proof — `unique_prev` holds (3 writers, RC & RR):** Forced simultaneous read of row `42` + racing `INSERT`s → exactly one succeeds per round, retries resolve cleanly, unbroken `prev_id` chain, exact final balance.

### 8.2 High-Concurrency Stress Tests (Both Strategies, Both Isolation Levels)
1. **Parallel hammer:** 100 concurrent requests (50 credits + 50 debits of `100`) from opening balance `100,000,000` (covers all debits under any ordering, so no legitimate `409` is possible) → for Pattern A all 100 succeed and final balance = opening; for Pattern B final balance must equal opening + Σ(successful credits) − Σ(successful debits) computed from actual results (spurious stale-read `409`s are allowed semantics, §5.3); chain verifier passes either way.
2. **Last-dollar overdraft race:** Opening balance `1000`, 50 concurrent debits of `300` → **exactly 3 succeed**, final balance = `100`, never negative. Pattern A: the other 47 return `409`. Pattern B: the other 47 return `409` or (rarely, only if the test-config retry budget is exhausted) `503` — assert the exact success count and final balance, and that no other outcome (e.g. `500`, negative balance) occurs.
3. **Genesis race:** Freshly seeded table (`balance = 0`), 50 concurrent credits of `100` → final balance = `5000`, unbroken chain from the `opening` row (verifies zero deadlock even when inserting the very first credit right after the `opening` entry).
4. **Rollback safety (Pattern A):** Inject forced error after `INSERT` before `COMMIT` → transaction rolls back cleanly; balance and row count unchanged.

---

## 9. Load Test & Benchmark Plan

All scenarios use `amount_cents = 100` for every credit/debit unless stated otherwise. k6 runs closed-loop (VU count = concurrency, no think time) with a 15s request timeout so lock-queue waits surface as data instead of client aborts.

### 9.1 Scenarios (k6 scripts)
| ID | Scenario | Mix | Starting Float | What It Measures |
|---|---|---|---|---|
| **S1** | Credit-only saturation ramp | 100% `POST /credit` | `0` | Raw write ceiling & scaling curve as contention rises |
| **S2** | Balanced mixed hot ledger | 50% credit / 50% debit | `100,000,000` cents | Realistic credit+debit write path without draining |
| **S3** | Near-zero debit contention | 100% `POST /debit` (`100` cents) | `10,000` cents (100 wins) | Rejection path (`409`) speed & zero-overdraft under heavy burst |
| **S4** | Read + Write mixed | 80% `GET /balance`, 20% credit/debit | `100,000,000` cents | Proves readers (`GET /balance`) never block under heavy write locking |

### 9.2 Benchmark Matrix

**Primary matrix (S1 & S2):**
- **Strategy:** `opening_lock` vs `unique_prev`
- **Concurrency (VUs):** `1, 10, 25, 50, 100, 200`
- **Isolation level:** `READ COMMITTED` vs `REPEATABLE READ`
- **Durability:** `strict` (full matrix) + `relaxed` (subset: VUs `{1, 25, 100}` on `READ COMMITTED` to isolate fsync vs lock/retry cost)

**Clean, Seed & Execution Protocol per Cell (`scripts/run-matrix.sh` + `scripts/reset.ts`):**
1. **Stop stale server:** Terminate any leftover Hono process (enforced via `trap` on exit/error) and verify port is free.
2. **Clean & seed DB (`scripts/reset.ts --initial-balance <cents>`):**
   - `TRUNCATE TABLE ledger_opening; TRUNCATE TABLE ledger_unique_prev;` (clears all rows, resets `AUTO_INCREMENT`, reclaims undo/index pages so prior cells never skew latency).
   - Insert exactly one `entry_type = 'opening'` row into each table with the scenario's `INITIAL_BALANCE_CENTS` (`0` for S1, `100_000_000` for S2/S4, `10_000` for S3).
   - Assert post-seed clean state: `COUNT(*) === 1`, exact 1 `opening` row, exact `balance_after_cents === INITIAL_BALANCE_CENTS` (and `prev_id === 0` in `ledger_unique_prev`). Fail fast if assertion fails.
3. **Start server & health check:** Boot Hono with the cell's exact `LEDGER_STRATEGY`, `DB_ISOLATION_LEVEL`, and `DB_POOL_SIZE`; wait until `GET /health` returns `{ ok: true, strategy, isolation, genesis_ok: true }`.
4. **Warmup (`10s`):** Run short warmup traffic so Node JIT, MySQL connection pool, and InnoDB buffer pool are warm.
5. **Re-clean & re-seed before steady window:** Run `scripts/reset.ts --initial-balance <cents>` again right after warmup so the measured window starts from an exact 1-row clean state (prevents warmup writes from draining S3's `10,000`-cent float or skewing row/ID accounting).
6. **Baseline MySQL counters:** Capture `SHOW GLOBAL STATUS LIKE 'Innodb_row_lock%'` immediately before the steady run.
7. **Steady measurement (`30s`, or `60s` for hero cells `{1, 25, 100}`):** Run k6 script and save JSON summary.
8. **Post-run diff & invariant verification:** Diff `Innodb_row_lock%` counters against baseline, run `scripts/verify.ts --expected-writes <k6_201_count>`, and **fail the cell if ANY invariant fails**.
9. **Repeats:** Run **3 repeats** (report the **median**) for the primary comparison subset only: `strict` + `READ COMMITTED` + VUs `{1, 25, 100}` + scenarios `{S1, S2}` + both strategies (12 cells). All other cells run once. Group cells by durability profile so MySQL is recreated once per profile, not per cell (§7).
10. **Final teardown:** Stop server cleanly on script exit.

**Optional HTTP-isolation microbenchmark (`scripts/bench-direct-db.ts`):**
- Runs S1 at `{1, 25, 100}` concurrency directly from Node → MySQL (no Hono/HTTP) for both strategies to quantify how much latency is HTTP vs MySQL.

### 9.3 Metrics Collected per Cell

**Application / k6 metrics:**
- Throughput (`tx/s` of successful `201` writes)
- Latency: `p50`, `p95`, `p99`, `max` (ms), reported **separately per status class** (successful `201` writes vs `409` rejections vs `503`s) — a single blended percentile mostly measures whichever class dominates the scenario (e.g. S3 after the float drains is almost all `409`)
- Error breakdown: `409` (expected insufficient funds), `503` (timeout / retries exhausted), `500`
- Retry telemetry (critical for comparing Pattern A vs Pattern B):
  - Total retries, mean retries per committed tx, `p99` retries per tx
  - Failure reasons (`1062` duplicate `prev_id`, `1213` deadlock, `1205` lock wait timeout)

**MySQL / Post-run metrics:**
- `Innodb_row_lock_waits`, `Innodb_row_lock_time_avg`, `Innodb_row_lock_time_max`
- `AUTO_INCREMENT` IDs burned (`max_id - committed_rows` — measures wasted optimistic inserts in Pattern B)
- `scripts/verify.ts` pass/fail + chain length + final balance
- Diagnostic timing breakdown (`ENABLE_TIMING=true` short run at 1 VU and 50 VUs)

### 9.4 Hypotheses to Verify (Not Assume)
- At **1 VU** (zero contention), `unique_prev` should match or beat `opening_lock` (fewer round-trips: 2 vs 5, no explicit `BEGIN`/`COMMIT` or extra gate query).
- At **high contention (50–200 VUs)**, `opening_lock` forms a single InnoDB lock-wait queue — wake-up order is **not** guaranteed FIFO (InnoDB does not promise fair lock granting), so tail latency, not ordering, is the measurable claim (higher predictable throughput, lower wasted work, rising tail latency proportional to queue depth), whereas `unique_prev` suffers colliding `1062` storms (rising retry count, wasted CPU & burned IDs, higher p99 / potential `503` retry exhaustion if backoff is poorly tuned).
- Under **strict durability**, fsync dominates single-writer hold time (~1–5ms), capping serial throughput regardless of strategy; under **relaxed durability**, lock-queue vs retry-storm differences widen dramatically.

---

## 10. Proposed Project Layout

```text
poc-trx/
├── PRD.md
├── RESULTS.md                  # Benchmark tables, host specs, analysis (generated after runs)
├── docker-compose.yml          # MySQL 8.4 (strict + relaxed config mount)
├── mysql/
│   ├── strict.cnf
│   └── relaxed.cnf
├── db/
│   └── schema.sql              # Both ledger_opening & ledger_unique_prev tables
├── package.json
├── tsconfig.json
├── .env.example
├── src/
│   ├── config.ts               # Env parsing & defaults
│   ├── db.ts                   # mysql2 pool + per-connection isolation setup
│   ├── ledger/
│   │   ├── types.ts            # Common LedgerStrategy interface + timing types
│   │   ├── opening-lock.ts     # Pattern A implementation
│   │   ├── unique-prev.ts      # Pattern B implementation
│   │   └── index.ts            # Strategy factory + genesis verification
│   ├── routes.ts               # Hono routes + Zod schemas
│   └── index.ts                # Server entrypoint
├── scripts/
│   ├── reset.ts                # Truncate & re-seed genesis row(s)
│   ├── verify.ts               # Post-run invariant & prev_id chain verifier
│   ├── bench-direct-db.ts      # Bare Node -> MySQL benchmark (no HTTP)
│   └── run-matrix.sh           # Automated benchmark runner -> JSON/CSV + RESULTS.md
├── load/
│   ├── s1-credit-ramp.js
│   ├── s2-mixed-50-50.js
│   ├── s3-debit-race.js
│   └── s4-read-write.js
└── tests/
    ├── locking-proofs.test.ts  # Deterministic 3-connection proofs
    └── concurrency.test.ts     # High-concurrency stress & invariant tests
```

---

## 11. Implementation Roadmap & Milestones

| Phase | Deliverable | Exit Criteria | Est. Effort |
|---|---|---|---|
| **Phase 1** | Docker Compose (`mysql:8.4` strict/relaxed), `schema.sql`, `package.json`, `reset.ts`, `verify.ts` | Container healthy; schema seeds cleanly; `verify.ts` passes on fresh table | ~10 min |
| **Phase 2** | `db.ts`, `opening-lock.ts`, `unique-prev.ts`, Hono `routes.ts` & `index.ts` | Both strategies handle `/credit`, `/debit`, `/balance`, `/ledger`, `/health` | ~15 min |
| **Phase 3** | Vitest suite (`locking-proofs.test.ts` + `concurrency.test.ts`) | All proof & concurrency tests green on MySQL 8.4 | ~45–60 min |
| **Phase 4** | k6 scripts (`S1–S4`) + `bench-direct-db.ts` + `run-matrix.sh` | Single-cell smoke run completes & passes `verify.ts` | ~30 min |
| **Phase 5** | Full benchmark execution & `RESULTS.md` analysis | All matrix cells verified; comparative charts/tables written | ~75–90 min execution (30 cells; 3 repeats on the 12-cell primary subset) + analysis |

---

## 12. Acceptance Criteria

1. Both `opening_lock` and `unique_prev` pass 100% of deterministic locking-proof and stress tests under both `READ COMMITTED` and `REPEATABLE READ`.
2. Every benchmark cell in `RESULTS.md` passes `scripts/verify.ts` with zero invariant violations.
3. `RESULTS.md` reports host hardware/versions, throughput, p50/p95/p99 latency, retry stats, burned IDs, InnoDB lock wait stats, HTTP vs direct-DB overhead, and clear recommendations on when `opening_lock` beats `unique_prev` and vice versa.
