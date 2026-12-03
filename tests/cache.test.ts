import { describe, it, expect } from "vitest";
import { TtlCache } from "../src/lib/cache";

/** A clock the test drives by hand, so nothing has to sleep. */
function fakeClock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    }
  };
}

describe("TtlCache", () => {
  it("returns a value before the time to live and misses after it", () => {
    const clock = fakeClock();
    const c = new TtlCache<string>(10, clock.now);
    c.set("a", "alpha", 1000);

    expect(c.get("a")).toBe("alpha");
    clock.advance(999);
    expect(c.get("a")).toBe("alpha");
    clock.advance(1);
    expect(c.get("a")).toBeUndefined();
  });

  it("counts an expiry as both an expiry and a miss, and frees the slot", () => {
    const clock = fakeClock();
    const c = new TtlCache<number>(10, clock.now);
    c.set("a", 1, 100);
    clock.advance(100);

    expect(c.get("a")).toBeUndefined();
    const s = c.stats();
    expect(s.expired).toBe(1);
    expect(s.misses).toBe(1);
    expect(s.size).toBe(0);
  });

  it("evicts the least recently used key once it is over the cap", () => {
    const c = new TtlCache<number>(3);
    c.set("a", 1, 60_000);
    c.set("b", 2, 60_000);
    c.set("c", 3, 60_000);

    // Touching "a" makes "b" the oldest.
    expect(c.get("a")).toBe(1);
    c.set("d", 4, 60_000);

    expect(c.get("b")).toBeUndefined();
    expect(c.get("a")).toBe(1);
    expect(c.get("c")).toBe(3);
    expect(c.get("d")).toBe(4);
    expect(c.stats().evicted).toBe(1);
  });

  it("never grows past the cap, however many distinct keys arrive", () => {
    const c = new TtlCache<number>(32);
    for (let i = 0; i < 5000; i++) c.set(`k${i}`, i, 60_000);
    expect(c.stats().size).toBe(32);
  });

  it("sacrifices an already expired entry before a live one", () => {
    const clock = fakeClock();
    const c = new TtlCache<string>(2, clock.now);
    c.set("short", "s", 100);
    c.set("long", "l", 60_000);
    clock.advance(200); // "short" is now dead, "long" is still good

    c.set("fresh", "f", 60_000);

    expect(c.get("long")).toBe("l");
    expect(c.get("fresh")).toBe("f");
    expect(c.stats().evicted).toBe(0);
  });

  it("replacing a key keeps one entry and restarts its clock", () => {
    const clock = fakeClock();
    const c = new TtlCache<string>(10, clock.now);
    c.set("a", "first", 1000);
    clock.advance(900);
    c.set("a", "second", 1000);
    clock.advance(900);

    expect(c.get("a")).toBe("second");
    expect(c.stats().size).toBe(1);
    expect(c.stats().replaced).toBe(1);
  });

  it("reports age and remaining life without counting a hit", () => {
    const clock = fakeClock();
    const c = new TtlCache<string>(10, clock.now);
    c.set("a", "alpha", 1000);
    clock.advance(400);

    expect(c.ageOf("a")).toEqual({ ageMs: 400, remainingMs: 600 });
    expect(c.ageOf("missing")).toBeNull();
    expect(c.stats().hits).toBe(0);
    expect(c.stats().misses).toBe(0);

    clock.advance(600);
    expect(c.ageOf("a")).toBeNull();
  });

  it("prunes every dead entry and leaves the living ones", () => {
    const clock = fakeClock();
    const c = new TtlCache<number>(10, clock.now);
    c.set("a", 1, 100);
    c.set("b", 2, 100);
    c.set("c", 3, 60_000);
    clock.advance(200);

    expect(c.prune()).toBe(2);
    expect(c.stats().size).toBe(1);
    expect(c.get("c")).toBe(3);
  });

  it("refuses a nonsense cap or time to live instead of behaving oddly later", () => {
    expect(() => new TtlCache<number>(0)).toThrow(/maxEntries/);
    expect(() => new TtlCache<number>(-1)).toThrow(/maxEntries/);
    expect(() => new TtlCache<number>(1.5)).toThrow(/maxEntries/);

    const c = new TtlCache<number>(4);
    expect(() => c.set("a", 1, 0)).toThrow(/ttlMs/);
    expect(() => c.set("a", 1, -5)).toThrow(/ttlMs/);
    expect(() => c.set("a", 1, Number.NaN)).toThrow(/ttlMs/);
  });
});

describe("market data cache window policy", () => {
  it("treats a window ending today or later as live, not as settled history", async () => {
    const { cacheTtlForWindow, CACHE_TTL } = await import("../src/lib/marketData");
    const today = "2026-12-03";

    // The live snapshot asks for today as the end date, every time.
    expect(cacheTtlForWindow("2026-12-03", today)).toBe(CACHE_TTL.live);
    // A future end date is still an open window.
    expect(cacheTtlForWindow("2026-12-31", today)).toBe(CACHE_TTL.live);
    // A window that closed yesterday will not gain new bars.
    expect(cacheTtlForWindow("2026-12-02", today)).toBe(CACHE_TTL.history);
    expect(cacheTtlForWindow("2020-01-01", today)).toBe(CACHE_TTL.history);
  });

  it("keeps the live window short enough to track a trading session", async () => {
    const { CACHE_TTL } = await import("../src/lib/marketData");
    // The bug this replaced held an answer for the whole UTC day. Anything
    // approaching an hour would bring it back.
    expect(CACHE_TTL.live).toBeLessThanOrEqual(15 * 60 * 1000);
    expect(CACHE_TTL.live).toBeGreaterThan(0);
    expect(CACHE_TTL.history).toBeGreaterThan(CACHE_TTL.live);
  });
});
