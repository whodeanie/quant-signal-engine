// What a monitor needs to know, and nothing it does not.
//
// A process meant to stay up needs an endpoint that answers one question
// honestly: is this thing actually able to do its job right now. "The web
// server responded" is not that question. A Next.js route will happily return
// 200 while every market data source behind it is throttled into silence,
// which is exactly the state this app was in when the symbol lookup went
// quiet.
//
// So health is defined by the data path, not by the process being alive:
//
//   ok        at least one source that can return bars is usable
//   degraded  some sources are tripped, at least one is still usable
//   down      every source that can return bars has an open circuit
//
// The distinction between degraded and down is the one a supervisor acts on.
// Degraded is normal and self healing: NASDAQ is slow, Yahoo picks it up.
// Down means no amount of waiting inside this process will help, and that is
// worth waking something up for.
//
// The default check makes no network calls. It reports what the last real
// requests already learned, so a monitor polling every thirty seconds costs
// nothing and does not itself become the thing that trips the rate limits.

import { providerHealth, type ProviderHealth } from "./resilience";
import { barsCacheStats } from "./marketData";
import type { CacheStats } from "./cache";

export type HealthStatus = "ok" | "degraded" | "down";

export type HealthReport = {
  status: HealthStatus;
  /** ISO timestamp of this check. */
  asOf: string;
  /** Seconds this process has been up. */
  uptimeSeconds: number;
  /** Set when status is not ok, saying what is wrong in one line. */
  detail?: string;
  providers: ProviderHealth[];
  cache: CacheStats;
  /** Resident memory in megabytes, so a slow leak is visible from outside. */
  memoryMb: number;
  /** Present only on a deep check. */
  probe?: ProbeResult;
};

export type ProbeResult = {
  ok: boolean;
  symbol: string;
  /** The most recent bar the data path could actually produce. */
  lastBarDate: string | null;
  source: string | null;
  latencyMs: number;
  error?: string;
};

/**
 * Sources that can return bars. yahoo_search is deliberately not here: symbol
 * autocomplete being throttled is an inconvenience, not an outage, and letting
 * it drive the status would have the health endpoint crying wolf all day.
 */
const BARS_PROVIDERS = new Set(["nasdaq", "yahoo", "alphavantage"]);

const startedAt = Date.now();

function statusFrom(providers: ProviderHealth[]): { status: HealthStatus; detail?: string } {
  const bars = providers.filter((p) => BARS_PROVIDERS.has(p.name));

  // Nothing has been asked yet. A fresh process is not unhealthy, it is idle,
  // and claiming otherwise would fail every deploy's first health check.
  if (bars.length === 0) return { status: "ok" };

  const open = bars.filter((p) => p.state === "open");
  const usable = bars.filter((p) => p.state !== "open");

  if (usable.length === 0) {
    return {
      status: "down",
      detail: `Every market data source has an open circuit: ${open
        .map((p) => `${p.name} (${p.lastError ?? "unknown error"})`)
        .join(", ")}`
    };
  }
  if (open.length > 0) {
    return {
      status: "degraded",
      detail: `${open.map((p) => p.name).join(", ")} tripped, still serving from ${usable
        .map((p) => p.name)
        .join(", ")}`
    };
  }
  return { status: "ok" };
}

function memoryMb(): number {
  if (typeof process === "undefined" || typeof process.memoryUsage !== "function") return 0;
  return Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10;
}

/** The cheap check. No network calls, so it is safe to poll often. */
export function healthReport(): HealthReport {
  const providers = providerHealth();
  const { status, detail } = statusFrom(providers);
  return {
    status,
    asOf: new Date().toISOString(),
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    ...(detail ? { detail } : {}),
    providers,
    cache: barsCacheStats(),
    memoryMb: memoryMb()
  };
}

/**
 * The expensive check: actually fetch a symbol end to end.
 *
 * This is what you run after a deploy, or when the cheap check looks fine and
 * you want to know whether the data path really works rather than whether it
 * worked the last time somebody asked. It goes through the same cache as
 * everything else, so back to back deep checks are nearly free and only the
 * first one proves anything. A live window is cached for five minutes, so a
 * deep check spaced further apart than that is a real end to end test and one
 * run more often is mostly reading the cache back.
 */
export async function deepHealthReport(symbol = "SPY"): Promise<HealthReport> {
  const started = Date.now();
  let probe: ProbeResult;
  try {
    const { snapshotSymbol } = await import("./liveSignals");
    const snap = await snapshotSymbol(symbol);
    probe = {
      ok: true,
      symbol: snap.symbol,
      lastBarDate: snap.lastBarDate,
      source: snap.source,
      latencyMs: Date.now() - started
    };
  } catch (err) {
    probe = {
      ok: false,
      symbol: symbol.toUpperCase(),
      lastBarDate: null,
      source: null,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err)
    };
  }

  const base = healthReport();
  // A failed probe is the strongest evidence there is. It outranks a cheap
  // check that still looked fine because no source had tripped yet.
  if (!probe.ok && base.status === "ok") {
    return {
      ...base,
      status: "degraded",
      detail: `Live probe for ${probe.symbol} failed: ${probe.error}`,
      probe
    };
  }
  return { ...base, probe };
}
