// AI commentary generator.
//
// When ANTHROPIC_API_KEY is set, sends a compact summary of the backtest
// result to Claude and asks for one paragraph of regime aware analysis. When
// the key is missing or the call fails, returns a deterministic template
// paragraph so the page never breaks and never silently shows nothing.
//
// The deterministic path is not a degraded mode to be embarrassed about. It
// states the same numbers in the same order. The model earns its place by
// reading the shape of the result, not by inventing facts, so the prompt
// forbids forward looking claims.

import Anthropic from "@anthropic-ai/sdk";
import type { AICommentary, BacktestResult } from "./types";
import { STRATEGY_META } from "./strategies";

/** The model that writes commentary. Change in one place. */
const MODEL = "claude-opus-5-5";
const MODEL_LABEL = "Claude Opus 5.5";

/**
 * Thinking is always on for this model and cannot be disabled, so effort is
 * the only depth control. A six sentence summary of numbers already computed
 * is not hard reasoning, and low effort keeps both latency and cost down.
 */
const EFFORT = "low" as const;

/** Headroom for adaptive thinking plus the paragraph itself. */
const MAX_TOKENS = 4096;

function pct(n: number): string {
  return `${(n * 100).toFixed(2)}%`;
}

function describeBuyHoldComparison(result: BacktestResult): string {
  const stratReturn = result.stats.totalReturnPct;
  const bhReturn = result.stats.buyHoldReturnPct;
  const diff = stratReturn - bhReturn;
  if (Math.abs(diff) < 0.01) return "in line with buy and hold";
  return diff > 0
    ? `${pct(diff)} above buy and hold over the same window`
    : `${pct(-diff)} below buy and hold over the same window`;
}

function deterministicCommentary(result: BacktestResult, symbol: string): string {
  const meta = STRATEGY_META[result.strategy];
  const s = result.stats;
  const verdict = describeBuyHoldComparison(result);
  const sharpeText = s.sharpe >= 1 ? "respectable" : s.sharpe >= 0 ? "modest" : "negative";
  return [
    `${meta.name} on ${symbol} between ${s.startDate} and ${s.endDate} produced a total return of ${pct(s.totalReturnPct)}, ${verdict}.`,
    `Annualized return was ${pct(s.annualizedReturnPct)} with a Sharpe ratio of ${s.sharpe.toFixed(2)}, which is ${sharpeText} risk adjusted performance.`,
    `Across ${s.trades} closed trades the win rate landed at ${pct(s.winRatePct)} with the longest losing streak running ${s.longestLosingStreak} trades and the worst peak to trough drawdown reaching ${pct(s.maxDrawdownPct)}.`,
    `${meta.blurb}`
  ].join(" ");
}

const SYSTEM_PROMPT = [
  "You are a sober quantitative analyst writing one paragraph of plain English commentary on a backtest result.",
  "Avoid hype. Be specific about what worked and what failed, and say plainly when the strategy lost to buy and hold.",
  "Mention regime context (bull, bear, range bound, high volatility) only where the numbers support it.",
  "Never claim the strategy will work going forward, never give advice about whether to trade it, and never invent",
  "any number that is not in the data you were given.",
  "Never use em dashes, en dashes, or sentence break hyphens. Use a comma, a colon, a full stop, or a rewrite.",
  "Keep it to four to six sentences, and return the paragraph only with no preamble or heading."
].join(" ");

function buildSummary(result: BacktestResult, symbol: string) {
  const meta = STRATEGY_META[result.strategy];
  const s = result.stats;
  return {
    symbol,
    strategy: meta.name,
    strategy_rules: meta.blurb,
    window: `${s.startDate} to ${s.endDate}`,
    starting_capital: s.startingCapital,
    ending_equity: Math.round(s.endingEquity),
    total_return_pct: +(s.totalReturnPct * 100).toFixed(2),
    annualized_return_pct: +(s.annualizedReturnPct * 100).toFixed(2),
    sharpe: +s.sharpe.toFixed(2),
    max_drawdown_pct: +(s.maxDrawdownPct * 100).toFixed(2),
    win_rate_pct: +(s.winRatePct * 100).toFixed(2),
    trades: s.trades,
    avg_win_pct: +(s.avgWinPct * 100).toFixed(2),
    avg_loss_pct: +(s.avgLossPct * 100).toFixed(2),
    longest_losing_streak: s.longestLosingStreak,
    buy_hold_return_pct: +(s.buyHoldReturnPct * 100).toFixed(2),
    buy_hold_annualized_pct: +(s.buyHoldAnnualizedPct * 100).toFixed(2)
  };
}

export async function generateAICommentary(result: BacktestResult, symbol: string): Promise<AICommentary> {
  const fallback: AICommentary = {
    paragraph: deterministicCommentary(result, symbol),
    fromModel: false,
    source: "Deterministic fallback"
  };

  if (!process.env.ANTHROPIC_API_KEY) return fallback;

  try {
    const client = new Anthropic();

    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: MAX_TOKENS,
      output_config: { effort: EFFORT },
      // Opt in to server side fallback: if a safety classifier declines the
      // request, the API re routes it inside the same call instead of
      // returning nothing.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content:
            "Write a single paragraph of analysis for this backtest result. Reference the buy and hold comparison explicitly.\n\n" +
            JSON.stringify(buildSummary(result, symbol), null, 2)
        }
      ]
    });

    // A refusal is an HTTP 200 with no usable content, so check before reading.
    if (response.stop_reason === "refusal") {
      console.warn("[aiCommentary] request declined:", response.stop_details);
      return fallback;
    }

    const text = response.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();

    if (!text) return fallback;

    return { paragraph: text, fromModel: true, source: MODEL_LABEL };
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) {
      console.warn("[aiCommentary] ANTHROPIC_API_KEY was rejected, using deterministic copy.");
    } else if (err instanceof Anthropic.RateLimitError) {
      console.warn("[aiCommentary] rate limited, using deterministic copy.");
    } else if (err instanceof Anthropic.APIError) {
      console.warn(`[aiCommentary] API error ${err.status}, using deterministic copy:`, err.message);
    } else {
      console.warn("[aiCommentary] unexpected failure, using deterministic copy:", err);
    }
    return fallback;
  }
}
