// Market data layer.
//
// Sources tried in order:
//   1. NASDAQ public quote API (free, no key, reliable from serverless).
//      Works for stocks (assetclass=stocks) and ETFs (assetclass=etf).
//   2. yahoo-finance2 chart API (free, no key, but Yahoo often rate limits
//      serverless IPs, so we try NASDAQ first).
//   3. Alpha Vantage TIME_SERIES_DAILY_ADJUSTED (free tier 500 req per day,
//      requires ALPHA_VANTAGE_API_KEY).
//
// Caching: results are held in a bounded cache whose entries expire. See
// cache.ts for why the lifetime of the process was the wrong answer. The short
// version is that a window ending today keeps changing while the market is
// open, and a process that stays up all day has to notice.

import yahooFinance from "yahoo-finance2";
import type { Bar } from "./types";
import { TtlCache, type CacheStats } from "./cache";
import { callProvider, CircuitOpenError } from "./resilience";

export type BarSource = "nasdaq" | "yahoo" | "alphavantage";

/**
 * Bars plus an honest account of what the data source actually covered.
 *
 * This matters more than it looks. The NASDAQ endpoint caps at roughly five
 * years of daily history, so a ten year request silently comes back as five.
 * Every statistic downstream, the buy and hold benchmark included, is then
 * computed over a different window than the one that was asked for. Reporting
 * `coverage` lets the caller say so out loud instead of quietly moving the
 * goalposts.
 */
export type BarsResult = {
  bars: Bar[];
  source: BarSource;
  coverage: Coverage;
};

export type Coverage = {
  requestedFrom: string;
  requestedTo: string;
  actualFrom: string;
  actualTo: string;
  /** True when the source could not reach back as far as the request asked. */
  truncated: boolean;
  /** Human readable explanation, only set when truncated is true. */
  note?: string;
};

/** Calendar days of slack before a gap counts as truncation rather than a weekend or a holiday. */
const START_TOLERANCE_DAYS = 10;

type CacheKey = string;

/**
 * How long a cached answer stays good.
 *
 * A window whose end date is today or later is still being written to: the
 * session is open, or the close has not been published yet, and new bars land
 * inside the window we already asked for. Five minutes is short enough that
 * the live page tracks the day and long enough that a page refresh, or four
 * symbols on one snapshot, does not mean four more round trips to NASDAQ.
 *
 * A window that ended in the past is settled history. It changes only when a
 * split or a dividend restates the adjusted closes, which is a once in a while
 * event, so twelve hours is generous and still bounded.
 */
const LIVE_TTL_MS = 5 * 60 * 1000;
const HISTORY_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * Entries, not bytes. Each entry is one symbol over one window, so roughly
 * 1,100 bars at the live lookback, which is a few hundred kilobytes at worst.
 * 256 of those is small, and the cap is what stops a long running process from
 * keeping every symbol it has ever been asked for.
 */
const MAX_CACHE_ENTRIES = 256;

const barsCache = new TtlCache<BarsResult>(MAX_CACHE_ENTRIES);

function makeKey(symbol: string, from: string, to: string): CacheKey {
  return `${symbol.toUpperCase()}|${from}|${to}`;
}

function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Live window or settled history, decided by whether `to` has already passed.
 * Exported because it is the whole of the stale data fix and deserves a test
 * that does not need the network.
 */
export function cacheTtlForWindow(to: string, today: string = utcToday()): number {
  return to >= today ? LIVE_TTL_MS : HISTORY_TTL_MS;
}

export const CACHE_TTL = { live: LIVE_TTL_MS, history: HISTORY_TTL_MS } as const;

/** For the health endpoint. Counters only, no market data. */
export function barsCacheStats(): CacheStats {
  return barsCache.stats();
}

/** Drop expired entries. Safe to call on a timer. */
export function pruneBarsCache(): number {
  return barsCache.prune();
}

/** Testing seam, and a way to force a refetch after a data source is fixed. */
export function clearBarsCache(): void {
  barsCache.clear();
}

function daysBetween(a: string, b: string): number {
  const ms = new Date(`${b}T00:00:00Z`).getTime() - new Date(`${a}T00:00:00Z`).getTime();
  return Math.round(ms / 86_400_000);
}

function describeCoverage(
  symbol: string,
  requestedFrom: string,
  requestedTo: string,
  bars: Bar[],
  source: BarSource
): Coverage {
  const actualFrom = bars[0]!.date;
  const actualTo = bars[bars.length - 1]!.date;
  const missingAtStart = daysBetween(requestedFrom, actualFrom);
  const truncated = missingAtStart > START_TOLERANCE_DAYS;

  const sourceLabel =
    source === "nasdaq" ? "NASDAQ" : source === "yahoo" ? "Yahoo Finance" : "Alpha Vantage";

  return {
    requestedFrom,
    requestedTo,
    actualFrom,
    actualTo,
    truncated,
    note: truncated
      ? `${sourceLabel} only returned history for ${symbol} back to ${actualFrom}, not the requested ${requestedFrom}. ` +
        `Every statistic below, including the buy and hold benchmark, is measured over ${actualFrom} to ${actualTo}.`
      : undefined
  };
}

/**
 * Fetch bars and report what was actually covered. Prefer this over fetchBars
 * anywhere the result is shown to a person.
 */
export async function fetchBarsDetailed(symbol: string, from: string, to: string): Promise<BarsResult> {
  const key = makeKey(symbol, from, to);
  const cached = barsCache.get(key);
  if (cached) return cached;

  let bars: Bar[] = [];
  let source: BarSource | null = null;
  const errors: string[] = [];

  // 1. NASDAQ first (most reliable from serverless).
  try {
    bars = await callProvider("nasdaq", () => fetchNasdaq(symbol, from, to));
    if (bars.length > 0) source = "nasdaq";
  } catch (err) {
    errors.push(`NASDAQ: ${errMsg(err)}`);
  }

  // 2. Yahoo as a second try. It carries deeper history than NASDAQ, so it is
  //    also the fallback when NASDAQ answers but cannot reach back far enough.
  if (bars.length === 0) {
    try {
      bars = await callProvider("yahoo", () => fetchYahoo(symbol, from, to));
      if (bars.length > 0) source = "yahoo";
    } catch (err) {
      errors.push(`Yahoo: ${errMsg(err)}`);
    }
  }

  // 3. Alpha Vantage (only when key is set).
  if (bars.length === 0 && process.env.ALPHA_VANTAGE_API_KEY) {
    try {
      const all = await callProvider("alphavantage", () => fetchAlphaVantage(symbol));
      bars = all.filter((b) => b.date >= from && b.date <= to);
      if (bars.length > 0) source = "alphavantage";
    } catch (err) {
      errors.push(`Alpha Vantage: ${errMsg(err)}`);
    }
  }

  if (bars.length === 0 || !source) {
    throw new Error(
      `No bars returned for ${symbol} between ${from} and ${to}. Sources tried: ${errors.join(" | ") || "none reached"}`
    );
  }

  // When the primary source short changed the window, see whether a deeper
  // source can do better before settling for the shorter history.
  let coverage = describeCoverage(symbol, from, to, bars, source);
  if (coverage.truncated && source === "nasdaq") {
    try {
      const deeper = await callProvider("yahoo", () => fetchYahoo(symbol, from, to));
      if (deeper.length > 0 && deeper[0]!.date < bars[0]!.date) {
        bars = deeper;
        source = "yahoo";
        coverage = describeCoverage(symbol, from, to, bars, source);
      }
    } catch {
      // Keep the shorter NASDAQ history and report the truncation honestly.
    }
  }

  const result: BarsResult = { bars, source, coverage };
  barsCache.set(key, result, cacheTtlForWindow(to));
  return result;
}

/** Bars only. Kept for callers that genuinely do not care about coverage. */
export async function fetchBars(symbol: string, from: string, to: string): Promise<Bar[]> {
  return (await fetchBarsDetailed(symbol, from, to)).bars;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type NasdaqRow = {
  date?: string;
  close?: string;
  volume?: string;
  open?: string;
  high?: string;
  low?: string;
};

/**
 * NASDAQ public quote API. Returns OHLC and volume for the requested window.
 * Works without an API key and is not aggressively rate limited from
 * serverless environments. The endpoint caps responses around 5 years of
 * daily data, so longer windows are fetched in yearly chunks and stitched
 * back together.
 *
 * Endpoint format:
 *   https://api.nasdaq.com/api/quote/{SYMBOL}/historical
 *     ?assetclass={stocks|etf|index}
 *     &fromdate=YYYY-MM-DD
 *     &todate=YYYY-MM-DD
 *     &limit=2000
 */
async function fetchNasdaq(symbol: string, from: string, to: string): Promise<Bar[]> {
  const startYear = parseInt(from.slice(0, 4), 10);
  const endYear = parseInt(to.slice(0, 4), 10);
  if (!Number.isFinite(startYear) || !Number.isFinite(endYear)) {
    throw new Error("Invalid from/to dates passed to NASDAQ fetcher");
  }

  // Try ETF assetclass first (works for SPY, QQQ, etc.). If empty, try stocks.
  const assetClasses: ("etf" | "stocks" | "index")[] = ["etf", "stocks", "index"];

  for (const assetClass of assetClasses) {
    const collected: Bar[] = [];
    let chunksSucceeded = 0;
    for (let y = startYear; y <= endYear; y += 5) {
      const chunkFrom = y === startYear ? from : `${y}-01-01`;
      const chunkToYear = Math.min(y + 4, endYear);
      const chunkTo = chunkToYear === endYear ? to : `${chunkToYear}-12-31`;
      try {
        const chunk = await fetchNasdaqChunk(symbol, chunkFrom, chunkTo, assetClass);
        if (chunk.length > 0) {
          collected.push(...chunk);
          chunksSucceeded += 1;
        }
      } catch {
        // continue, try next chunk
      }
    }
    if (chunksSucceeded > 0 && collected.length > 0) {
      // Deduplicate by date and sort ascending.
      const map = new Map<string, Bar>();
      for (const b of collected) map.set(b.date, b);
      return [...map.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    }
  }
  throw new Error("NASDAQ returned no data for any asset class");
}

async function fetchNasdaqChunk(
  symbol: string,
  from: string,
  to: string,
  assetClass: string
): Promise<Bar[]> {
  const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/historical?assetclass=${assetClass}&fromdate=${from}&todate=${to}&limit=4000`;
  const res = await fetch(url, {
    cache: "no-store",
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
      Accept: "application/json"
    }
  });
  if (!res.ok) throw new Error(`NASDAQ HTTP ${res.status}`);
  const json = (await res.json()) as {
    data?: { tradesTable?: { rows?: NasdaqRow[] } };
    status?: { rCode?: number };
  };
  const rows = json?.data?.tradesTable?.rows ?? [];
  if (rows.length === 0) throw new Error("NASDAQ returned an empty trades table");

  const bars: Bar[] = [];
  for (const row of rows) {
    const date = parseUsDate(row.date);
    if (!date) continue;
    const open = parseMoney(row.open);
    const high = parseMoney(row.high);
    const low = parseMoney(row.low);
    const close = parseMoney(row.close);
    const volume = parseInt((row.volume ?? "0").replace(/,/g, ""), 10) || 0;
    if (!Number.isFinite(open) || !Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(close)) {
      continue;
    }
    bars.push({ date, open, high, low, close, adjClose: close, volume });
  }
  return bars;
}

function parseUsDate(s: string | undefined): string | null {
  if (!s) return null;
  // Format: MM/DD/YYYY
  const m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return null;
  return `${m[3]}-${m[1]}-${m[2]}`;
}

function parseMoney(s: string | undefined): number {
  if (!s) return NaN;
  return Number(s.replace(/[$,]/g, ""));
}

async function fetchYahoo(symbol: string, from: string, to: string): Promise<Bar[]> {
  const period1 = new Date(from);
  const period2 = new Date(to);
  // chart() supersedes historical(); returns objects with adjclose populated.
  const result = await yahooFinance.chart(symbol, {
    period1,
    period2,
    interval: "1d"
  });
  const quotes = result.quotes ?? [];
  const bars: Bar[] = [];
  for (const q of quotes) {
    if (
      q.date &&
      typeof q.open === "number" &&
      typeof q.high === "number" &&
      typeof q.low === "number" &&
      typeof q.close === "number" &&
      typeof q.volume === "number"
    ) {
      const adjClose = typeof q.adjclose === "number" ? q.adjclose : q.close;
      bars.push({
        date: q.date.toISOString().slice(0, 10),
        open: q.open,
        high: q.high,
        low: q.low,
        close: q.close,
        adjClose,
        volume: q.volume
      });
    }
  }
  return bars;
}

type AlphaVantageRow = {
  "1. open": string;
  "2. high": string;
  "3. low": string;
  "4. close": string;
  "5. adjusted close"?: string;
  "6. volume"?: string;
  "5. volume"?: string;
};

async function fetchAlphaVantage(symbol: string): Promise<Bar[]> {
  const key = process.env.ALPHA_VANTAGE_API_KEY;
  if (!key) {
    throw new Error(
      "ALPHA_VANTAGE_API_KEY is not set and Yahoo Finance is unreachable. Cannot fetch market data."
    );
  }
  const url = new URL("https://www.alphavantage.co/query");
  url.searchParams.set("function", "TIME_SERIES_DAILY_ADJUSTED");
  url.searchParams.set("symbol", symbol);
  url.searchParams.set("outputsize", "full");
  url.searchParams.set("apikey", key);

  const res = await fetch(url.toString(), { cache: "no-store" });
  if (!res.ok) throw new Error(`Alpha Vantage HTTP ${res.status}`);
  const json = (await res.json()) as { "Time Series (Daily)"?: Record<string, AlphaVantageRow> };
  const series = json["Time Series (Daily)"];
  if (!series) throw new Error("Alpha Vantage returned no series. Likely rate limited.");

  const bars: Bar[] = [];
  for (const date of Object.keys(series).sort()) {
    const row = series[date];
    if (!row) continue;
    bars.push({
      date,
      open: Number(row["1. open"]),
      high: Number(row["2. high"]),
      low: Number(row["3. low"]),
      close: Number(row["4. close"]),
      adjClose: Number(row["5. adjusted close"] ?? row["4. close"]),
      volume: Number(row["6. volume"] ?? row["5. volume"] ?? 0)
    });
  }
  return bars;
}

export type SymbolMatch = { symbol: string; name: string };

/**
 * The outcome of a symbol lookup, with "nothing matched" kept separate from
 * "the lookup is not working".
 *
 * The old version returned a bare array and swallowed every error with
 * `catch { return [] }`. So when Yahoo started answering the search endpoint
 * with the words "Too Many Requests", every query in the app came back as an
 * empty list and the box said there was no such symbol. A throttled upstream
 * and a typo looked identical, which is the worst way for a dependency to
 * fail: silently, and in a way that blames the user.
 */
export type SymbolSearchResult =
  | { status: "ok"; results: SymbolMatch[] }
  | { status: "unavailable"; results: []; message: string };

/**
 * Symbol autocomplete using Yahoo Finance search. Returns up to 8 candidates.
 *
 * Yahoo is the only source here, and it rate limits hard, which is exactly why
 * the result type has to be able to say so.
 */
export async function searchSymbols(query: string): Promise<SymbolSearchResult> {
  if (!query.trim()) return { status: "ok", results: [] };
  try {
    const result = await callProvider(
      "yahoo_search",
      () => yahooFinance.search(query, { quotesCount: 8, newsCount: 0 }),
      // Autocomplete runs on a keystroke debounce. A long retry budget would
      // queue behind the next keystroke and make the box feel stuck, so one
      // quick retry and then an honest answer.
      { retry: { attempts: 2, baseDelayMs: 250, maxDelayMs: 500 } }
    );
    const quotes = result.quotes ?? [];
    const results = quotes
      .filter((q) => "symbol" in q && q.symbol)
      .map((q) => {
        const symbol = (q as { symbol?: string }).symbol ?? "";
        const name =
          (q as { shortname?: string; longname?: string }).shortname ??
          (q as { longname?: string }).longname ??
          symbol;
        return { symbol, name };
      })
      .filter((x) => x.symbol);
    return { status: "ok", results };
  } catch (err) {
    return {
      status: "unavailable",
      results: [],
      message:
        err instanceof CircuitOpenError
          ? "Symbol lookup is paused because Yahoo is rate limiting. Type the ticker directly."
          : "Symbol lookup is unavailable right now. Type the ticker directly."
    };
  }
}
