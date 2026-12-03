import { NextResponse } from "next/server";
import { snapshotWatchlist } from "@/lib/liveSignals";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_SYMBOLS = 8;

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const raw = url.searchParams.get("symbols") ?? "SPY,QQQ,AAPL,NVDA";
    const symbols = raw
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean)
      .filter((s, i, arr) => arr.indexOf(s) === i)
      .slice(0, MAX_SYMBOLS);

    if (symbols.length === 0) {
      return NextResponse.json({ error: "at least one symbol is required" }, { status: 400 });
    }

    const snapshot = await snapshotWatchlist(symbols);
    return NextResponse.json(snapshot, {
      headers: { "cache-control": "no-store" }
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    console.error("[/api/live]", err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
