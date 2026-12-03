import { NextResponse } from "next/server";
import { deepHealthReport, healthReport } from "@/lib/health";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/health          cheap check, no network calls, safe to poll
 * GET /api/health?deep=1   fetches a symbol end to end to prove the data path
 *
 * The HTTP status carries the verdict so a monitor can act on it without
 * parsing the body: 200 for ok and degraded, 503 for down. Degraded stays 200
 * deliberately. It means the fallback chain is doing its job, and a supervisor
 * that restarts on degraded would restart all day for no reason.
 */
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const deep = searchParams.get("deep");
  const wantsDeep = deep === "1" || deep === "true";
  const symbol = (searchParams.get("symbol") ?? "SPY").trim().toUpperCase() || "SPY";

  const report = wantsDeep ? await deepHealthReport(symbol) : healthReport();

  return NextResponse.json(report, {
    status: report.status === "down" ? 503 : 200,
    headers: { "cache-control": "no-store" }
  });
}
