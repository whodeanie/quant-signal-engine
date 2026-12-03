import { describe, it, expect, beforeEach } from "vitest";
import { callProvider, resetProviderHealth, setClock } from "../src/lib/resilience";
import { healthReport } from "../src/lib/health";
import { clearBarsCache } from "../src/lib/marketData";

const noSleep = async () => {};

/** Drive a named source to an open circuit without any real waiting. */
async function trip(name: string) {
  await expect(
    callProvider(name, async () => Promise.reject(new Error("HTTP 503 down")), {
      retry: { attempts: 1 },
      breaker: { threshold: 1, cooldownMs: 60_000 },
      sleepFn: noSleep
    })
  ).rejects.toThrow();
}

async function succeed(name: string) {
  await callProvider(name, async () => "ok", { sleepFn: noSleep });
}

beforeEach(() => {
  resetProviderHealth();
  setClock();
  clearBarsCache();
});

describe("healthReport status", () => {
  it("calls a process that has not fetched anything yet ok, not broken", () => {
    // A fresh process is idle, not unhealthy. Reporting otherwise would fail
    // the first health check after every deploy.
    const r = healthReport();
    expect(r.status).toBe("ok");
    expect(r.providers).toEqual([]);
    expect(r.detail).toBeUndefined();
  });

  it("is ok while every source is answering", async () => {
    await succeed("nasdaq");
    await succeed("yahoo");
    expect(healthReport().status).toBe("ok");
  });

  it("is degraded when one source trips but another can still serve", async () => {
    await trip("nasdaq");
    await succeed("yahoo");

    const r = healthReport();
    expect(r.status).toBe("degraded");
    expect(r.detail).toContain("nasdaq");
    expect(r.detail).toContain("yahoo");
  });

  it("is down only when every bars source has an open circuit", async () => {
    await trip("nasdaq");
    await trip("yahoo");
    await trip("alphavantage");

    const r = healthReport();
    expect(r.status).toBe("down");
    expect(r.detail).toContain("Every market data source");
  });

  it("does not let a throttled symbol lookup claim the whole app is down", async () => {
    // yahoo_search going quiet is an inconvenience. Backtests and the live
    // page work fine without autocomplete, so it must not drive the status or
    // the endpoint would cry wolf through every Yahoo rate limit.
    await trip("yahoo_search");
    await succeed("nasdaq");

    const r = healthReport();
    expect(r.status).toBe("ok");
    expect(r.providers.map((p) => p.name)).toContain("yahoo_search");
  });

  it("is down when search is the only thing working", async () => {
    await succeed("yahoo_search");
    await trip("nasdaq");
    await trip("yahoo");

    expect(healthReport().status).toBe("down");
  });

  it("carries the numbers a monitor needs", async () => {
    await succeed("nasdaq");
    const r = healthReport();

    expect(r.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(r.memoryMb).toBeGreaterThan(0);
    expect(r.cache.maxEntries).toBeGreaterThan(0);
    expect(typeof r.asOf).toBe("string");
    expect(Number.isNaN(Date.parse(r.asOf))).toBe(false);
    const nasdaq = r.providers.find((p) => p.name === "nasdaq");
    expect(nasdaq?.lastSuccessAt).not.toBeNull();
    expect(nasdaq?.state).toBe("closed");
  });

  it("recovers to ok once a tripped source cools down and answers", async () => {
    let t = 9_000_000;
    setClock(() => t);

    await trip("nasdaq");
    await succeed("yahoo");
    expect(healthReport().status).toBe("degraded");

    t += 60_001;
    // Half open counts as usable, because the next call will be attempted.
    expect(healthReport().status).toBe("ok");
  });
});
