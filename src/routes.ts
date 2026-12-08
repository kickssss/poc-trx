import { Hono } from "hono";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import { LedgerError, type LedgerStrategy, type TxnType } from "./ledger/types.js";

const applySchema = z.object({
  amount_cents: z.number().int().positive().safe(),
});

function parsePagination(c: { req: { query: (name: string) => string | undefined } }): { limit: number; offset: number } | { error: string } {
  const rawLimit = c.req.query("limit");
  const rawOffset = c.req.query("offset");
  let limit = 50;
  let offset = 0;
  if (rawLimit !== undefined) {
    limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1) return { error: "limit must be a positive integer" };
    if (limit > 500) limit = 500;
  }
  if (rawOffset !== undefined) {
    offset = Number(rawOffset);
    if (!Number.isInteger(offset) || offset < 0) return { error: "offset must be a non-negative integer" };
  }
  return { limit, offset };
}

export function createApp(strategy: LedgerStrategy, cfg: AppConfig): Hono {
  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof LedgerError) {
      return c.json({ error: err.code, message: err.message }, err.status as 400 | 409 | 500 | 503);
    }
    console.error(err);
    return c.json({ error: "INTERNAL_ERROR", message: "Internal server error" }, 500);
  });

  const applyHandler = (type: TxnType) => async (c: import("hono").Context) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "VALIDATION_ERROR", message: "Request body must be valid JSON" }, 400);
    }
    const parsed = applySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "VALIDATION_ERROR", message: parsed.error.issues.map((i) => i.message).join("; ") }, 400);
    }
    const result = await strategy.apply(type, parsed.data.amount_cents);
    return c.json(result, 201);
  };

  app.post("/credit", applyHandler("credit"));
  app.post("/debit", applyHandler("debit"));

  app.get("/balance", async (c) => {
    const bal = await strategy.getBalance();
    return c.json({ id: bal.id, balance_after_cents: bal.balance_after_cents, strategy: strategy.name });
  });

  app.get("/ledger", async (c) => {
    const page = parsePagination(c);
    if ("error" in page) return c.json({ error: "VALIDATION_ERROR", message: page.error }, 400);
    const entries = await strategy.list(page.limit, page.offset);
    return c.json({ entries, strategy: strategy.name });
  });

  app.get("/health", async (c) => {
    try {
      await strategy.ping();
      await strategy.verifyGenesis();
      return c.json({
        ok: true,
        strategy: strategy.name,
        isolation: cfg.isolationLevel,
        pool_size: cfg.dbPoolSize,
        genesis_ok: true,
      });
    } catch (err) {
      console.error(err);
      return c.json({ ok: false, strategy: strategy.name, genesis_ok: false }, 503);
    }
  });

  return app;
}
