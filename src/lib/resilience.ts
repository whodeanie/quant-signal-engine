// Retries, circuit breakers, and a record of how each data source is behaving.
//
// The fallback chain in marketData.ts is good at the thing it was written for:
// if NASDAQ has no answer, ask Yahoo, then Alpha Vantage. What it does not do
// is distinguish "this source said no" from "this source is having a bad
// minute", and it has no memory, so a source that is down is re-asked on every
// single request. Each of those attempts costs a full network timeout before
// the chain moves on, and the chain is walked once per symbol.
//
// Three things fix that, and they share state, so they live together:
//
//   Retry. A 429 or a 502 is not an answer, it is a request to come back. Try
//   again with exponential backoff and jitter. A 404 is an answer, so do not.
//
//   Circuit breaker. After enough consecutive failures, stop asking for a
//   cooldown and fail immediately instead. One probe is let through when the
//   cooldown ends, and a success closes the circuit. This is what turns a dead
//   source from a per request timeout into a per cooldown timeout.
//
//   Health record. Last success, last failure, the error text, consecutive
//   failure count, circuit state. This is what the health endpoint reports and
//   what makes a supervisor's job possible.
//
// Nothing here knows what a bar is. It wraps any async call made to somebody
// else's server.

export type CircuitState = "closed" | "open" | "half_open";

export type ProviderHealth = {
  name: string;
  state: CircuitState;
  /** ISO timestamp of the last call that worked, or null if none ever has. */
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  totalCalls: number;
  totalFailures: number;
  /** Calls refused without being attempted because the circuit was open. */
  shortCircuited: number;
  totalRetries: number;
  /** When the circuit next lets a probe through, if it is open. */
  openUntil: string | null;
  /** Milliseconds the last successful call took, for spotting a slow source. */
  lastLatencyMs: number | null;
};

export type RetryPolicy = {
  /** Total attempts, so 1 means no retry. */
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
};

export type BreakerPolicy = {
  /** Consecutive failures that trip the circuit. */
  threshold: number;
  cooldownMs: number;
};

export const DEFAULT_RETRY: RetryPolicy = { attempts: 3, baseDelayMs: 400, maxDelayMs: 4000 };
export const DEFAULT_BREAKER: BreakerPolicy = { threshold: 4, cooldownMs: 60_000 };

/**
 * Raised when a call is refused because the circuit is open. Carries the flag
 * so the caller can tell "I did not even try" apart from "I tried and it
 * failed", which matters when deciding whether to report a source as down.
 */
export class CircuitOpenError extends Error {
  readonly shortCircuited = true;
  constructor(name: string, until: number) {
    super(`${name} circuit is open for another ${Math.max(0, Math.round((until - clock()) / 1000))}s`);
    this.name = "CircuitOpenError";
  }
}

type Record_ = {
  name: string;
  consecutiveFailures: number;
  totalCalls: number;
  totalFailures: number;
  shortCircuited: number;
  totalRetries: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastError: string | null;
  openUntil: number | null;
  /** True once a probe is in flight after a cooldown, so only one goes. */
  probing: boolean;
  lastLatencyMs: number | null;
};

const records = new Map<string, Record_>();

/**
 * The clock, injectable.
 *
 * The breaker is defined in terms of elapsed time, so a test that cannot move
 * time has to either sleep or assert on a race. Both are how flaky tests get
 * written. `setClock` replaces the source of now for the whole module.
 */
let clock: () => number = Date.now;

/** Testing seam. Pass nothing to go back to the wall clock. */
export function setClock(fn?: () => number): void {
  clock = fn ?? Date.now;
}

function recordFor(name: string): Record_ {
  let r = records.get(name);
  if (!r) {
    r = {
      name,
      consecutiveFailures: 0,
      totalCalls: 0,
      totalFailures: 0,
      shortCircuited: 0,
      totalRetries: 0,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastError: null,
      openUntil: null,
      probing: false,
      lastLatencyMs: null
    };
    records.set(name, r);
  }
  return r;
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function stateOf(r: Record_, now: number): CircuitState {
  if (r.openUntil === null) return "closed";
  if (now >= r.openUntil) return "half_open";
  return "open";
}

/** Every source that has been called at least once, in name order. */
export function providerHealth(): ProviderHealth[] {
  const now = clock();
  return [...records.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((r) => ({
      name: r.name,
      state: stateOf(r, now),
      lastSuccessAt: iso(r.lastSuccessAt),
      lastFailureAt: iso(r.lastFailureAt),
      lastError: r.lastError,
      consecutiveFailures: r.consecutiveFailures,
      totalCalls: r.totalCalls,
      totalFailures: r.totalFailures,
      shortCircuited: r.shortCircuited,
      totalRetries: r.totalRetries,
      openUntil: r.openUntil !== null && now < r.openUntil ? iso(r.openUntil) : null,
      lastLatencyMs: r.lastLatencyMs
    }));
}

/** Testing seam. */
export function resetProviderHealth(): void {
  records.clear();
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Whether an error is worth trying again.
 *
 * Retrying a 404 or a 400 just wastes the budget: the server understood and
 * said no. A 429, a 5xx, a timeout, a reset socket, or a body that came back
 * as prose where JSON was expected are all transient. Yahoo in particular
 * answers a throttle with the bare text "Too Many Requests", which surfaces as
 * a JSON parse error, so that string is matched directly.
 */
export function isTransient(e: unknown): boolean {
  const m = errMessage(e).toLowerCase();
  if (/\b(429|408|425|500|502|503|504|509|522|524)\b/.test(m)) return true;
  if (/\b(400|401|403|404|422)\b/.test(m)) return false;
  return (
    m.includes("too many requests") ||
    m.includes("rate limit") ||
    m.includes("timeout") ||
    m.includes("timed out") ||
    m.includes("econnreset") ||
    m.includes("econnrefused") ||
    m.includes("enotfound") ||
    m.includes("eai_again") ||
    m.includes("socket hang up") ||
    m.includes("network") ||
    m.includes("fetch failed") ||
    m.includes("is not valid json") ||
    m.includes("unexpected token")
  );
}

function backoff(attempt: number, policy: RetryPolicy): number {
  const raw = policy.baseDelayMs * 2 ** (attempt - 1);
  const capped = Math.min(raw, policy.maxDelayMs);
  // Full jitter. Several symbols fetch at once, and lockstep retries would
  // arrive at the throttled source as one burst all over again.
  return Math.round(capped * (0.5 + Math.random() * 0.5));
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export type CallOptions = {
  retry?: Partial<RetryPolicy>;
  breaker?: Partial<BreakerPolicy>;
  /** Override for tests. */
  sleepFn?: (ms: number) => Promise<void>;
};

/**
 * Run `fn` as a call to the named source, with retries, a circuit breaker, and
 * health recording.
 *
 * Throws CircuitOpenError without calling `fn` when the circuit is open, and
 * otherwise throws whatever the last attempt threw.
 */
export async function callProvider<T>(
  name: string,
  fn: () => Promise<T>,
  options: CallOptions = {}
): Promise<T> {
  const retry: RetryPolicy = { ...DEFAULT_RETRY, ...options.retry };
  const breaker: BreakerPolicy = { ...DEFAULT_BREAKER, ...options.breaker };
  const nap = options.sleepFn ?? sleep;
  const r = recordFor(name);
  const now = clock();
  const state = stateOf(r, now);

  if (state === "open") {
    r.shortCircuited += 1;
    throw new CircuitOpenError(name, r.openUntil!);
  }
  // Half open: let exactly one probe through and refuse the rest, so a source
  // coming back up is not hit by everything that queued behind it.
  if (state === "half_open") {
    if (r.probing) {
      r.shortCircuited += 1;
      throw new CircuitOpenError(name, now + breaker.cooldownMs);
    }
    r.probing = true;
  }

  let lastError: unknown = new Error(`${name} made no attempt`);

  try {
    for (let attempt = 1; attempt <= Math.max(1, retry.attempts); attempt++) {
      r.totalCalls += 1;
      const startedAt = clock();
      try {
        const value = await fn();
        r.lastLatencyMs = clock() - startedAt;
        r.lastSuccessAt = clock();
        r.consecutiveFailures = 0;
        r.openUntil = null;
        r.lastError = null;
        return value;
      } catch (err) {
        lastError = err;
        r.totalFailures += 1;
        r.lastFailureAt = clock();
        r.lastError = errMessage(err);
        const more = attempt < retry.attempts;
        if (!more || !isTransient(err)) break;
        r.totalRetries += 1;
        await nap(backoff(attempt, retry));
      }
    }

    // Every attempt failed.
    r.consecutiveFailures += 1;
    if (r.consecutiveFailures >= breaker.threshold) {
      r.openUntil = clock() + breaker.cooldownMs;
    }
    throw lastError;
  } finally {
    r.probing = false;
  }
}
