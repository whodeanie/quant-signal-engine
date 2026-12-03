"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AreaChart,
  Area,
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  CartesianGrid
} from "recharts";
import type { LiveSnapshot, StrategyState, SymbolSnapshot } from "@/lib/liveSignals";
import { Disclaimer } from "@/components/Disclaimer";
import { fmtPct } from "@/lib/format";

const STORAGE_KEY = "quant-signal-engine.watchlist.v1";
const DEFAULT_SYMBOLS = ["SPY", "QQQ", "AAPL", "NVDA"];
const REFRESH_OPTIONS = [
  { label: "Off", ms: 0 },
  { label: "30s", ms: 30_000 },
  { label: "1m", ms: 60_000 },
  { label: "5m", ms: 300_000 }
];

function PositionPill({ state }: { state: StrategyState }) {
  const long = state.position === "long";
  return (
    <span
      className={[
        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold uppercase tracking-wide",
        long
          ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/40"
          : "bg-ink-700 text-ink-300 border border-ink-600"
      ].join(" ")}
    >
      <span className={["h-1.5 w-1.5 rounded-full", long ? "bg-emerald-400" : "bg-ink-400"].join(" ")} />
      {long ? "Long" : "Flat"}
    </span>
  );
}

function Sparkline({ snap }: { snap: SymbolSnapshot }) {
  const up = snap.changePct >= 0;
  const stroke = up ? "#34d399" : "#f87171";
  const id = `spark-${snap.symbol}`;
  return (
    <div style={{ width: "100%", height: 64 }}>
      <ResponsiveContainer>
        <AreaChart data={snap.spark} margin={{ top: 4, right: 0, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={stroke} stopOpacity={0.35} />
              <stop offset="100%" stopColor={stroke} stopOpacity={0} />
            </linearGradient>
          </defs>
          <Tooltip
            contentStyle={{ background: "#171c28", border: "1px solid #3a4254", color: "#f6f7f9", fontSize: 12 }}
            labelFormatter={(d) => String(d)}
            formatter={(v: number) => [`$${v.toFixed(2)}`, "Close"]}
          />
          <YAxis hide domain={["dataMin", "dataMax"]} />
          <Area
            type="monotone"
            dataKey="close"
            stroke={stroke}
            strokeWidth={1.75}
            fill={`url(#${id})`}
            dot={false}
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

function SymbolCard({ snap }: { snap: SymbolSnapshot }) {
  const up = snap.changePct >= 0;
  const longCount = snap.strategies.filter((s) => s.position === "long").length;

  return (
    <div className="card flex flex-col gap-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-lg font-bold tracking-tight">{snap.symbol}</h3>
            <span className="badge">{longCount} of 3 long</span>
          </div>
          <p className="subtle">Close {snap.lastBarDate}</p>
        </div>
        <div className="text-right">
          <div className="text-xl font-semibold tabular-nums">${snap.lastClose.toFixed(2)}</div>
          <div className={["text-sm font-medium tabular-nums", up ? "text-emerald-400" : "text-red-400"].join(" ")}>
            {up ? "+" : ""}
            {fmtPct(snap.changePct)}
          </div>
        </div>
      </div>

      <Sparkline snap={snap} />

      <div className="flex flex-col divide-y divide-ink-700/70 border-t border-ink-700/70">
        {snap.strategies.map((s) => (
          <div key={s.strategy} className="flex flex-col gap-1 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium">{s.name}</span>
              <div className="flex items-center gap-2">
                {s.changedToday && (
                  <span className="rounded-full border border-signal-gold/50 bg-signal-gold/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-signal-gold">
                    Flipped
                  </span>
                )}
                <PositionPill state={s} />
              </div>
            </div>
            <p className="subtle">{s.reading}</p>
            <p className="text-xs text-ink-400">
              {s.runIsFloor ? (
                <>
                  Held at least {s.daysInState} bars. The run reaches the start of usable history, so the real
                  change date is before {s.since}.
                </>
              ) : (
                <>
                  Held {s.daysInState} {s.daysInState === 1 ? "bar" : "bars"}, since {s.since}
                </>
              )}
            </p>
          </div>
        ))}
      </div>

      {snap.coverage.truncated && (
        <p className="text-xs text-amber-300/90">History starts {snap.coverage.actualFrom}, shorter than requested.</p>
      )}
    </div>
  );
}

/** Stacked view of how many of the watchlist are long under each strategy. */
function ExposureChart({ symbols }: { symbols: SymbolSnapshot[] }) {
  const data = useMemo(() => {
    if (symbols.length === 0) return [];
    const ids = symbols[0]!.strategies.map((s) => ({ id: s.strategy, name: s.name }));
    return ids.map(({ id, name }) => ({
      name,
      long: symbols.filter((sym) => sym.strategies.find((s) => s.strategy === id)?.position === "long").length,
      total: symbols.length
    }));
  }, [symbols]);

  if (data.length === 0) return null;

  return (
    <div className="card">
      <h3 className="font-semibold mb-1">How much of the watchlist each rule wants to hold</h3>
      <p className="subtle mb-3">
        Three rules reading the same {symbols.length} symbols. Wide gaps between them usually mean the market is
        between regimes.
      </p>
      <div className="flex flex-col gap-3">
        {data.map((d) => {
          const pct = d.total > 0 ? (d.long / d.total) * 100 : 0;
          return (
            <div key={d.name} className="flex items-center gap-3">
              <span className="w-48 shrink-0 text-sm">{d.name}</span>
              <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-ink-700">
                <div
                  className="h-full rounded-full bg-signal-gold transition-all duration-500"
                  style={{ width: `${pct}%` }}
                />
              </div>
              <span className="w-16 shrink-0 text-right text-sm tabular-nums text-ink-300">
                {d.long} / {d.total}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Normalised price lines so symbols on different scales are comparable. */
function RelativeChart({ symbols }: { symbols: SymbolSnapshot[] }) {
  const { data, keys } = useMemo(() => {
    const byDate = new Map<string, Record<string, number | string>>();
    const ks: string[] = [];
    for (const sym of symbols) {
      if (sym.spark.length === 0) continue;
      ks.push(sym.symbol);
      const base = sym.spark[0]!.close;
      for (const p of sym.spark) {
        const row = byDate.get(p.date) ?? { date: p.date };
        row[sym.symbol] = base > 0 ? +(((p.close / base - 1) * 100).toFixed(2)) : 0;
        byDate.set(p.date, row);
      }
    }
    const rows = [...byDate.values()].sort((a, b) => (String(a.date) < String(b.date) ? -1 : 1));
    return { data: rows, keys: ks };
  }, [symbols]);

  const palette = ["#D4A574", "#60a5fa", "#34d399", "#f472b6", "#fbbf24", "#a78bfa", "#fb923c", "#22d3ee"];
  if (data.length === 0) return null;

  return (
    <div className="card">
      <h3 className="font-semibold mb-1">Last 60 bars, rebased to zero</h3>
      <p className="subtle mb-3">Percent move from the start of the window, so different price levels line up.</p>
      <div style={{ width: "100%", height: 300 }}>
        <ResponsiveContainer>
          <LineChart data={data} margin={{ top: 8, right: 16, left: 0, bottom: 0 }}>
            <CartesianGrid stroke="#262d3c" strokeDasharray="3 3" />
            <XAxis dataKey="date" tick={{ fill: "#a8b1bf", fontSize: 12 }} minTickGap={40} />
            <YAxis tick={{ fill: "#a8b1bf", fontSize: 12 }} tickFormatter={(v) => `${v}%`} />
            <Tooltip
              contentStyle={{ background: "#171c28", border: "1px solid #3a4254", color: "#f6f7f9" }}
              formatter={(v: number, n: string) => [`${v > 0 ? "+" : ""}${v}%`, n]}
            />
            {keys.map((k, i) => (
              <Line
                key={k}
                type="monotone"
                dataKey={k}
                stroke={palette[i % palette.length]}
                strokeWidth={2}
                dot={false}
                isAnimationActive={false}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>
      <div className="mt-2 flex flex-wrap gap-3">
        {keys.map((k, i) => (
          <span key={k} className="flex items-center gap-1.5 text-xs text-ink-300">
            <span className="h-2 w-2 rounded-full" style={{ background: palette[i % palette.length] }} />
            {k}
          </span>
        ))}
      </div>
    </div>
  );
}

export default function LiveClient() {
  const [symbols, setSymbols] = useState<string[]>(() => {
    if (typeof window === "undefined") return DEFAULT_SYMBOLS;
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      const parsed = raw ? (JSON.parse(raw) as string[]) : null;
      return Array.isArray(parsed) && parsed.length > 0 ? parsed : DEFAULT_SYMBOLS;
    } catch {
      return DEFAULT_SYMBOLS;
    }
  });
  const [draft, setDraft] = useState("");
  const [snapshot, setSnapshot] = useState<LiveSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshMs, setRefreshMs] = useState(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(symbols));
  }, [symbols]);

  const refresh = useCallback(async () => {
    if (symbols.length === 0) {
      setSnapshot(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/live?symbols=${encodeURIComponent(symbols.join(","))}`, { cache: "no-store" });
      const json = (await res.json()) as LiveSnapshot & { error?: string };
      if (!res.ok || json.error) throw new Error(json.error ?? `Server returned ${res.status}`);
      setSnapshot(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : "unknown error");
    } finally {
      setLoading(false);
    }
  }, [symbols]);

  // Kick the first load off on the next tick rather than inside the effect
  // body, so the loading flag does not cascade a render during mount.
  useEffect(() => {
    const id = setTimeout(() => void refresh(), 0);
    return () => clearTimeout(id);
  }, [refresh]);

  useEffect(() => {
    if (timer.current) clearInterval(timer.current);
    if (refreshMs > 0) {
      timer.current = setInterval(() => void refresh(), refreshMs);
    }
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, [refreshMs, refresh]);

  function addSymbol(e: React.FormEvent) {
    e.preventDefault();
    const s = draft.trim().toUpperCase();
    if (!s) return;
    if (symbols.includes(s)) {
      setDraft("");
      return;
    }
    if (symbols.length >= 8) {
      setError("Eight symbols is the limit, to keep the free data sources happy.");
      return;
    }
    setSymbols([...symbols, s]);
    setDraft("");
  }

  const asOf = snapshot ? new Date(snapshot.asOf) : null;

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">Live signals</h1>
        <p className="muted mt-1">
          What the three rule sets say about your watchlist right now, from the latest daily close. This is a
          read only view. Nothing here places an order.
        </p>
      </div>

      <div className="card flex flex-col gap-3">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <form onSubmit={addSymbol} className="flex items-end gap-2">
            <div>
              <label className="label" htmlFor="add-symbol">
                Add symbol
              </label>
              <input
                id="add-symbol"
                className="input w-40"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="TSLA"
                autoComplete="off"
              />
            </div>
            <button type="submit" className="btn">
              Add
            </button>
          </form>

          <div className="flex items-end gap-2">
            <div>
              <span className="label">Auto refresh</span>
              <div className="flex gap-1">
                {REFRESH_OPTIONS.map((o) => (
                  <button
                    key={o.label}
                    type="button"
                    onClick={() => setRefreshMs(o.ms)}
                    className={[
                      "rounded-md border px-2.5 py-1.5 text-xs transition",
                      refreshMs === o.ms
                        ? "border-signal-gold bg-signal-gold/20 text-signal-gold"
                        : "border-ink-600 bg-ink-700 text-ink-300 hover:bg-ink-600"
                    ].join(" ")}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            </div>
            <button type="button" className="btn-primary" onClick={() => void refresh()} disabled={loading}>
              {loading ? "Refreshing" : "Refresh now"}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          {symbols.map((s) => (
            <span key={s} className="badge flex items-center gap-1.5">
              {s}
              <button
                type="button"
                onClick={() => setSymbols(symbols.filter((x) => x !== s))}
                className="text-ink-400 hover:text-ink-50"
                aria-label={`Remove ${s}`}
              >
                &times;
              </button>
            </span>
          ))}
          {symbols.length === 0 && <span className="subtle">Watchlist is empty. Add a symbol to begin.</span>}
        </div>

        <p className="subtle">
          {asOf
            ? `Last updated ${asOf.toLocaleTimeString()}. Daily bars, so this moves once per trading day.`
            : "Not loaded yet."}
        </p>
      </div>

      {error && (
        <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200">{error}</div>
      )}

      {snapshot && snapshot.errors.length > 0 && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
          {snapshot.errors.map((e) => (
            <div key={e.symbol}>
              <span className="font-semibold">{e.symbol}:</span> {e.message}
            </div>
          ))}
        </div>
      )}

      {snapshot && snapshot.symbols.length > 0 && (
        <>
          <ExposureChart symbols={snapshot.symbols} />
          <RelativeChart symbols={snapshot.symbols} />
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {snapshot.symbols.map((s) => (
              <SymbolCard key={s.symbol} snap={s} />
            ))}
          </div>
        </>
      )}

      <Disclaimer />
    </div>
  );
}
