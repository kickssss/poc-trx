import http from "k6/http";
import { Counter, Trend } from "k6/metrics";

const writes201 = new Counter("ledger_writes_201");
const retriesTotal = new Counter("ledger_retries_total");
const latency201 = new Trend("ledger_latency_201", true);
const latency409 = new Trend("ledger_latency_409", true);
const latency503 = new Trend("ledger_latency_503", true);
const latencyOther = new Trend("ledger_latency_other", true);
const reads200 = new Counter("ledger_reads_200");

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:3000";
const AMOUNT_CENTS = parseInt(__ENV.AMOUNT_CENTS || "100", 10);

export const options = {
  scenarios: {
    steady: {
      executor: "constant-vus",
      vus: parseInt(__ENV.VUS || "10", 10),
      duration: __ENV.DURATION || "30s",
    },
  },
};

const params = { headers: { "Content-Type": "application/json" }, timeout: "15s" };

function record(res) {
  const ms = res.timings.duration;
  if (res.status === 201) {
    writes201.add(1);
    latency201.add(ms);
    try {
      const body = res.json();
      if (typeof body.retries === "number") retriesTotal.add(body.retries);
    } catch (_) {
      /* ignore */
    }
  } else if (res.status === 200) {
    reads200.add(1);
  } else if (res.status === 409) {
    latency409.add(ms);
  } else if (res.status === 503) {
    latency503.add(ms);
  } else {
    latencyOther.add(ms);
  }
}

export default function () {
  // S3: near-zero debit contention. Runner seeds only 10,000 cents (100 wins of 100);
  // after the float drains, latency here measures the 409 rejection path.
  record(http.post(`${BASE_URL}/debit`, JSON.stringify({ amount_cents: AMOUNT_CENTS }), params));
}
