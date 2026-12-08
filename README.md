# poc-trx — MySQL single-table ledger transaction benchmark

Measures the real throughput, latency, retry behavior, and consistency guarantees of a
**single-table MySQL accounting ledger** (no `wallets` table — the current balance is the
`balance_after_cents` of the latest ledger row), served over a small Hono HTTP API.

Two concurrency-control patterns are implemented behind the same API and benchmarked
head-to-head under identical workloads, isolation levels, and durability settings:

| Pattern | Idea | Under contention |
|---|---|---|
| `opening_lock` (pessimistic) | `SELECT ... FOR UPDATE` on the fixed genesis row (`entry_type = 'opening'`), then read head + insert | One serial InnoDB lock queue: predictable latency, zero wasted work |
| `unique_prev` (optimistic) | Chain entries with `UNIQUE(prev_id)`; losers get `1062` and retry with jittered backoff | Fast winners, retry storms: wasted CPU, burned IDs, tail-latency spikes, possible `503`s |

The naive alternative — locking the moving latest row with
`SELECT ... ORDER BY id DESC LIMIT 1 FOR UPDATE` — is proven broken in the test suite:
stale-balance reads under `READ COMMITTED`, gap-lock deadlocks (`1213`) under
`REPEATABLE READ`. See [PRD.md](PRD.md) for the full design and
[tests/locking-proofs.test.ts](tests/locking-proofs.test.ts) for deterministic
3-connection proofs of every failure mode and both fixes.

## Quickstart

Requirements: Node ≥ 20, `pnpm`, Docker.

```bash
pnpm install
cp .env.example .env
pnpm db:up                              # MySQL 8.4 on localhost:3307 (strict durability)
pnpm reset -- --initial-balance 100000  # truncate + seed genesis rows (both tables)

LEDGER_STRATEGY=opening_lock pnpm start # or: unique_prev
curl -X POST localhost:3000/credit -H 'content-type: application/json' -d '{"amount_cents":500}'
curl localhost:3000/balance
```

Endpoints: `POST /credit`, `POST /debit` (`{amount_cents}`), `GET /balance`,
`GET /ledger?limit=&offset=`, `GET /health`.

## Tests

```bash
pnpm db:up
pnpm test    # 23 tests: deterministic locking proofs + concurrency stress, RC & RR
```

## Benchmarks

```bash
./scripts/run-matrix.sh   # full PRD matrix (strict + relaxed subset, k6 via Docker if not installed)
```

The runner handles the full per-cell protocol: stop stale server → truncate + seed →
health check → warmup → **re-seed** → baseline InnoDB counters → steady run →
`scripts/verify.ts` invariant check (balance chain, `prev_id` chain, sum vs final).
Durability profiles are MySQL config files (`mysql/strict.cnf`, `mysql/relaxed.cnf`);
switching recreates the container.

## Headline result (50 VUs, 100s, credit-only, strict durability, READ COMMITTED)

| Metric | `opening_lock` | `unique_prev` |
|---|---|---|
| Throughput | **172.6 tx/s** | 132.2 tx/s |
| p50 / p95 / p99 | 205 / 518 / 1,522 ms | 128 / 1,186 / 2,353 ms |
| Errors | 0 | 475 `503`s (3.5%) |
| Retries / burned IDs | 0 / 0 | 115,866 / 135,341 |

`opening_lock` trades latency for certainty: every request queues and succeeds.
`unique_prev` wins the median (someone always wins the race instantly) but pays with a
~2× worse tail, wasted work, and retry exhaustion under contention. Under relaxed
durability (no fsync per commit) both go ~10× faster and fsync stops being the ceiling —
results on Docker storage are comparative, not production capacity numbers.

## Layout

```
src/ledger/opening-lock.ts   Pattern A implementation
src/ledger/unique-prev.ts    Pattern B implementation (+ explicit-tx diagnostic mode)
src/db.ts                    mysql2 pool, per-connection isolation, backoff helpers
scripts/reset.ts             truncate + genesis seed (asserted)
scripts/verify.ts            post-run invariant verifier (chain + sum + prev_id)
scripts/run-matrix.ts        benchmark runner (protocol above)
scripts/bench-direct-db.ts   Node->MySQL only benchmark (no HTTP overhead)
load/s1..s4                  k6 scenarios (credit ramp, mixed, debit race, read+write)
tests/                       locking proofs + concurrency stress
```

Full spec, invariants, and benchmark matrix: [PRD.md](PRD.md).
