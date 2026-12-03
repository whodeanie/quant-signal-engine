import { describe, it, expect, beforeEach } from "vitest";
import {
  callProvider,
  providerHealth,
  resetProviderHealth,
  isTransient,
  CircuitOpenError,
  setClock
} from "../src/lib/resilience";

/** No real waiting. Records what the backoff asked for so it can be asserted. */
function instantSleep() {
  const waits: number[] = [];
  return {
    waits,
    fn: async (ms: number) => {
      waits.push(ms);
    }
  };
}

function health(name: string) {
  const h = providerHealth().find((p) => p.name === name);
  if (!h) throw new Error(`no health record for ${name}`);
  return h;
}

/** A clock the test drives, so breaker timing never depends on real waiting. */
function fakeClock(start = 5_000_000) {
  let t = start;
  setClock(() => t);
  return { advance: (ms: number) => { t += ms; } };
}

beforeEach(() => {
  resetProviderHealth();
  setClock();
});

describe("isTransient", () => {
  it("retries a throttle or a server error", () => {
    expect(isTransient(new Error("NASDAQ HTTP 429"))).toBe(true);
    expect(isTransient(new Error("NASDAQ HTTP 503"))).toBe(true);
    expect(isTransient(new Error("socket hang up"))).toBe(true);
    expect(isTransient(new Error("fetch failed"))).toBe(true);
    expect(isTransient(new Error("ECONNRESET"))).toBe(true);
  });

  it("recognises the shape Yahoo uses to say it is throttling", () => {
    // Yahoo answers a throttle with the bare words, not JSON, so the error
    // that reaches us is a parse failure.
    expect(isTransient(new SyntaxError('Unexpected token \'T\', "Too Many Requests" is not valid JSON'))).toBe(
      true
    );
  });

  it("does not retry an answer", () => {
    expect(isTransient(new Error("NASDAQ HTTP 404"))).toBe(false);
    expect(isTransient(new Error("HTTP 401 unauthorized"))).toBe(false);
    expect(isTransient(new Error("symbol is required"))).toBe(false);
  });
});

describe("callProvider retries", () => {
  it("returns the first success without sleeping", async () => {
    const sleep = instantSleep();
    const out = await callProvider("alpha", async () => "ok", { sleepFn: sleep.fn });
    expect(out).toBe("ok");
    expect(sleep.waits).toEqual([]);
    expect(health("alpha").totalRetries).toBe(0);
    expect(health("alpha").lastSuccessAt).not.toBeNull();
  });

  it("retries a transient failure and succeeds on a later attempt", async () => {
    const sleep = instantSleep();
    let calls = 0;
    const out = await callProvider(
      "alpha",
      async () => {
        calls += 1;
        if (calls < 3) throw new Error("HTTP 429 slow down");
        return "recovered";
      },
      { sleepFn: sleep.fn }
    );

    expect(out).toBe("recovered");
    expect(calls).toBe(3);
    expect(sleep.waits.length).toBe(2);
    // Exponential, and jittered, so each wait sits inside a band rather than
    // on an exact number.
    expect(sleep.waits[0]).toBeGreaterThanOrEqual(200);
    expect(sleep.waits[0]).toBeLessThanOrEqual(400);
    expect(sleep.waits[1]).toBeGreaterThanOrEqual(400);
    expect(sleep.waits[1]).toBeLessThanOrEqual(800);
    // A success resets the streak even though failures happened on the way.
    expect(health("alpha").consecutiveFailures).toBe(0);
  });

  it("gives up immediately on an error that is an answer", async () => {
    const sleep = instantSleep();
    let calls = 0;
    await expect(
      callProvider(
        "alpha",
        async () => {
          calls += 1;
          throw new Error("HTTP 404 no such symbol");
        },
        { sleepFn: sleep.fn }
      )
    ).rejects.toThrow(/404/);

    expect(calls).toBe(1);
    expect(sleep.waits).toEqual([]);
  });

  it("caps the backoff so a long retry budget cannot sleep for minutes", async () => {
    const sleep = instantSleep();
    await expect(
      callProvider("alpha", async () => Promise.reject(new Error("HTTP 503")), {
        retry: { attempts: 8, baseDelayMs: 1000, maxDelayMs: 3000 },
        breaker: { threshold: 99 },
        sleepFn: sleep.fn
      })
    ).rejects.toThrow();

    expect(sleep.waits.length).toBe(7);
    for (const w of sleep.waits) expect(w).toBeLessThanOrEqual(3000);
  });
});

describe("callProvider circuit breaker", () => {
  it("opens after the threshold is reached and then refuses without calling", async () => {
    const sleep = instantSleep();
    let calls = 0;
    const failing = async () => {
      calls += 1;
      throw new Error("HTTP 503 down");
    };

    // Two failing calls, each burning one attempt, trips a threshold of 2.
    for (let i = 0; i < 2; i++) {
      await expect(
        callProvider("beta", failing, { retry: { attempts: 1 }, breaker: { threshold: 2, cooldownMs: 60_000 }, sleepFn: sleep.fn })
      ).rejects.toThrow(/503/);
    }
    expect(calls).toBe(2);
    expect(health("beta").state).toBe("open");

    // The next one does not reach the function at all.
    await expect(
      callProvider("beta", failing, { retry: { attempts: 1 }, breaker: { threshold: 2, cooldownMs: 60_000 }, sleepFn: sleep.fn })
    ).rejects.toThrow(CircuitOpenError);

    expect(calls).toBe(2);
    expect(health("beta").shortCircuited).toBe(1);
    expect(health("beta").openUntil).not.toBeNull();
  });

  it("lets a probe through once the cooldown has passed, and closes on success", async () => {
    const clock = fakeClock();
    const sleep = instantSleep();
    const opts = { retry: { attempts: 1 }, breaker: { threshold: 1, cooldownMs: 60_000 }, sleepFn: sleep.fn };

    await expect(
      callProvider("gamma", async () => Promise.reject(new Error("HTTP 500")), opts)
    ).rejects.toThrow();
    expect(health("gamma").state).toBe("open");

    // Still inside the cooldown: refused without the function being reached.
    let reached = 0;
    await expect(
      callProvider("gamma", async () => { reached += 1; return "x"; }, opts)
    ).rejects.toThrow(CircuitOpenError);
    expect(reached).toBe(0);

    clock.advance(60_001);
    expect(health("gamma").state).toBe("half_open");

    const out = await callProvider("gamma", async () => "back", opts);
    expect(out).toBe("back");
    expect(health("gamma").state).toBe("closed");
    expect(health("gamma").consecutiveFailures).toBe(0);
    expect(health("gamma").openUntil).toBeNull();
  });

  it("keeps each source's circuit to itself", async () => {
    const sleep = instantSleep();
    const opts = { retry: { attempts: 1 }, breaker: { threshold: 1, cooldownMs: 60_000 }, sleepFn: sleep.fn };

    await expect(callProvider("down", async () => Promise.reject(new Error("HTTP 503")), opts)).rejects.toThrow();
    expect(health("down").state).toBe("open");

    // The healthy one is untouched.
    await expect(callProvider("up", async () => "fine", opts)).resolves.toBe("fine");
    expect(health("up").state).toBe("closed");
  });
});

describe("providerHealth", () => {
  it("reports nothing until a source has actually been called", () => {
    expect(providerHealth()).toEqual([]);
  });

  it("records latency, call counts, and the last error text", async () => {
    const sleep = instantSleep();
    await callProvider("delta", async () => "ok", { sleepFn: sleep.fn });
    await expect(
      callProvider("delta", async () => Promise.reject(new Error("HTTP 429 throttled")), {
        retry: { attempts: 1 },
        breaker: { threshold: 99 },
        sleepFn: sleep.fn
      })
    ).rejects.toThrow();

    const h = health("delta");
    expect(h.totalCalls).toBe(2);
    expect(h.totalFailures).toBe(1);
    expect(h.lastError).toMatch(/throttled/);
    expect(h.lastLatencyMs).not.toBeNull();
    expect(h.lastSuccessAt).not.toBeNull();
    expect(h.lastFailureAt).not.toBeNull();
  });

  it("lists sources in name order so the health page is stable", async () => {
    const sleep = instantSleep();
    await callProvider("zulu", async () => 1, { sleepFn: sleep.fn });
    await callProvider("alpha", async () => 1, { sleepFn: sleep.fn });
    await callProvider("mike", async () => 1, { sleepFn: sleep.fn });
    expect(providerHealth().map((p) => p.name)).toEqual(["alpha", "mike", "zulu"]);
  });
});
