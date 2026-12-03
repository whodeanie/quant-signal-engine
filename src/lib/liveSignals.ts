// Live signal state.
//
// Where the backtester answers "how would these rules have done", this module
// answers "what are these rules saying right now". Same pure strategy
// functions, same bars, no execution: it reads the last bar of daily history
// and reports the position each strategy would be holding, how long it has
// held it, and the indicator readings behind that call.
//
// Nothing here places an order or talks to a brokerage. It is a read only view
// of what the rules currently think, which is the thing worth watching.

import type { Bar, Side, StrategyId } from "./types";
import { fetchBarsDetailed, type BarSource, type Coverage } from "./marketData";
import { runStrategy, STRATEGY_META, DEFAULT_PARAMS } from "./strategies";
import { rsi, sma, bollinger } from "./indicators";

export type StrategyState = {
  strategy: StrategyId;
  name: string;
  /** What the rules say the position should be after the last close. */
  position: Side;
  /** Trading days the position has been held without changing. */
  daysInState: number;
  /** The date the current state began. */
  since: string;
  /**
   * True when the run reaches back to the indicator's warm up boundary, so the
   * real start is unknown and `daysInState` is a floor rather than a count.
   * A 200 day average needs 200 bars before it says anything, and every symbol
   * looks like it "changed" on the first bar the average exists.
   */
  runIsFloor: boolean;
  /** True when the position flipped on the most recent bar. */
  changedToday: boolean;
  /** Short plain English reading of the indicator behind the call. */
  reading: string;
};

export type SparkPoint = { date: string; close: number };

export type SymbolSnapshot = {
  symbol: string;
  lastClose: number;
  prevClose: number;
  changePct: number;
  lastBarDate: string;
  /** Recent closes for the sparkline, oldest first. */
  spark: SparkPoint[];
  strategies: StrategyState[];
  coverage: Coverage;
  /** Which data source actually answered, for the health probe and the UI. */
  source: BarSource;
};

export type LiveSnapshot = {
  /** When this snapshot was computed, ISO 8601. */
  asOf: string;
  symbols: SymbolSnapshot[];
  errors: { symbol: string; message: string }[];
};

/**
 * Calendar days of history pulled per symbol. The 200 day average alone eats
 * roughly 290 calendar days before it produces a single value, so a short
 * window would push every warm up boundary into the recent past and make real
 * signal runs impossible to tell apart from indicator start up.
 */
const LOOKBACK_DAYS = 1100;
const SPARK_BARS = 60;

/** Bars each strategy must see before its signal means anything. */
const WARMUP_BARS: Record<StrategyId, number> = {
  ma_crossover: DEFAULT_PARAMS.ma_crossover.slow,
  rsi_mean_reversion: DEFAULT_PARAMS.rsi_mean_reversion.period,
  bollinger_breakout: DEFAULT_PARAMS.bollinger_breakout.period
};

function isoDaysAgo(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString().slice(0, 10);
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function last<T>(xs: T[]): T | undefined {
  return xs[xs.length - 1];
}

/**
 * Walk backwards from the end of the signal series to find how long the
 * current position has been held.
 */
function stateRun(
  signals: Side[],
  bars: Bar[],
  warmupBars: number
): { daysInState: number; since: string; changedToday: boolean; runIsFloor: boolean } {
  const n = signals.length;
  const current = signals[n - 1]!;
  let i = n - 1;
  while (i > 0 && signals[i - 1] === current) i--;

  // Before the warm up boundary the indicator has no value and the strategy
  // defaults to flat, so a run that reaches it started at an unknown date.
  const runIsFloor = i <= warmupBars;

  return {
    daysInState: n - i,
    since: bars[i]!.date,
    changedToday: i === n - 1 && n > 1,
    runIsFloor
  };
}

function rsiReading(bars: Bar[]): string {
  const p = DEFAULT_PARAMS.rsi_mean_reversion;
  const vals = rsi(bars.map((b) => b.adjClose), p.period);
  const v = last(vals);
  if (!Number.isFinite(v)) return "Not enough history for an RSI reading.";
  const rv = v as number;
  const zone = rv < p.oversold ? "oversold" : rv > p.overbought ? "overbought" : "neutral";
  return `RSI ${rv.toFixed(1)}, ${zone}. Buys under ${p.oversold}, exits over ${p.overbought}.`;
}

function maReading(bars: Bar[]): string {
  const p = DEFAULT_PARAMS.ma_crossover;
  const closes = bars.map((b) => b.adjClose);
  const fast = last(sma(closes, p.fast));
  const slow = last(sma(closes, p.slow));
  if (!Number.isFinite(fast) || !Number.isFinite(slow)) {
    return `Needs ${p.slow} bars of history before this reads.`;
  }
  const f = fast as number;
  const s = slow as number;
  const gapPct = ((f - s) / s) * 100;
  const side = f > s ? "above" : "below";
  return `${p.fast} day ${f.toFixed(2)} is ${Math.abs(gapPct).toFixed(2)}% ${side} the ${p.slow} day ${s.toFixed(2)}.`;
}

function bollingerReading(bars: Bar[]): string {
  const p = DEFAULT_PARAMS.bollinger_breakout;
  const closes = bars.map((b) => b.adjClose);
  const { upper, middle, lower } = bollinger(closes, p.period, p.numStd);
  const u = last(upper);
  const m = last(middle);
  const l = last(lower);
  const c = last(closes);
  if (!Number.isFinite(u) || !Number.isFinite(m) || !Number.isFinite(l) || !Number.isFinite(c)) {
    return `Needs ${p.period} bars of history before this reads.`;
  }
  const close = c as number;
  const band = (u as number) - (l as number);
  const posInBand = band > 0 ? ((close - (l as number)) / band) * 100 : 50;
  return `Close ${close.toFixed(2)} sits ${posInBand.toFixed(0)}% up the band, mid ${(m as number).toFixed(2)}, upper ${(u as number).toFixed(2)}.`;
}

const READINGS: Record<StrategyId, (bars: Bar[]) => string> = {
  rsi_mean_reversion: rsiReading,
  ma_crossover: maReading,
  bollinger_breakout: bollingerReading
};

const ALL_STRATEGIES: StrategyId[] = ["ma_crossover", "rsi_mean_reversion", "bollinger_breakout"];

export async function snapshotSymbol(symbol: string): Promise<SymbolSnapshot> {
  const { bars, coverage, source } = await fetchBarsDetailed(symbol, isoDaysAgo(LOOKBACK_DAYS), todayIso());
  if (bars.length < 30) {
    throw new Error(`Only ${bars.length} bars available for ${symbol}, need at least 30.`);
  }

  const lastBar = bars[bars.length - 1]!;
  const prevBar = bars[bars.length - 2] ?? lastBar;

  const strategies: StrategyState[] = ALL_STRATEGIES.map((id) => {
    const signals = runStrategy(id, bars);
    const run = stateRun(signals, bars, WARMUP_BARS[id]);
    return {
      strategy: id,
      name: STRATEGY_META[id].name,
      position: signals[signals.length - 1]!,
      daysInState: run.daysInState,
      since: run.since,
      runIsFloor: run.runIsFloor,
      changedToday: run.changedToday,
      reading: READINGS[id](bars)
    };
  });

  return {
    symbol: symbol.toUpperCase(),
    lastClose: lastBar.adjClose,
    prevClose: prevBar.adjClose,
    changePct: prevBar.adjClose > 0 ? lastBar.adjClose / prevBar.adjClose - 1 : 0,
    lastBarDate: lastBar.date,
    spark: bars.slice(-SPARK_BARS).map((b) => ({ date: b.date, close: b.adjClose })),
    strategies,
    coverage,
    source
  };
}

export async function snapshotWatchlist(symbols: string[]): Promise<LiveSnapshot> {
  const settled = await Promise.allSettled(symbols.map((s) => snapshotSymbol(s)));
  const ok: SymbolSnapshot[] = [];
  const errors: { symbol: string; message: string }[] = [];

  settled.forEach((r, i) => {
    if (r.status === "fulfilled") ok.push(r.value);
    else errors.push({ symbol: symbols[i]!.toUpperCase(), message: r.reason?.message ?? "unknown error" });
  });

  return { asOf: new Date().toISOString(), symbols: ok, errors };
}
