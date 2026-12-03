import { NextResponse } from "next/server";
import { searchSymbols } from "@/lib/marketData";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const q = (searchParams.get("q") ?? "").trim();
  if (!q) return NextResponse.json({ status: "ok", results: [] });

  const outcome = await searchSymbols(q);

  // 503 rather than 200, because an empty list and a broken lookup are not the
  // same answer and a caller has to be able to tell them apart. Retry-After
  // reflects the breaker cooldown so a client can back off instead of hammering.
  if (outcome.status === "unavailable") {
    return NextResponse.json(outcome, {
      status: 503,
      headers: { "retry-after": "60", "cache-control": "no-store" }
    });
  }

  return NextResponse.json(outcome, {
    headers: { "cache-control": "no-store" }
  });
}
