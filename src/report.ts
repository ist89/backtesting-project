import type { EngineOutput } from "./engine/backtester.js";
import { PriceBook } from "./engine/pricebook.js";
import type { BacktestResult, LeaderTrade, ResolvedSettings } from "./types.js";

/**
 * Leader's own realized + unrealized PnL over the window, computed with the
 * SAME avg-cost accounting as the copier but with NO fees, NO slippage and
 * full position size. This is the "what the trader page shows" baseline that
 * the copier is measured against.
 *
 * Note: leader inventory open at the window start is unknown from public data,
 * so a SELL with no preceding tracked BUY books proceeds against a zero cost
 * basis. We therefore report leader PnL as a *windowed* figure and flag the
 * caveat in `assumptions[]`.
 */
function computeLeaderPnl(
  trades: LeaderTrade[],
  book: PriceBook,
  endUnix: number
): { pnlUsd: number; roiPercent: number } {
  const inv = new Map<string, { shares: number; cost: number }>();
  let realized = 0;
  let buyNotional = 0;

  for (const t of trades) {
    const p = inv.get(t.tokenId) ?? { shares: 0, cost: 0 };
    if (t.side === "BUY") {
      p.shares += t.shares;
      p.cost += t.shares * t.price;
      buyNotional += t.usdcSize;
    } else {
      const avg = p.shares > 0 ? p.cost / p.shares : t.price;
      const sellShares = Math.min(t.shares, p.shares > 0 ? p.shares : t.shares);
      realized += sellShares * (t.price - avg);
      p.shares = Math.max(0, p.shares - sellShares);
      p.cost = p.shares * avg;
    }
    inv.set(t.tokenId, p);
  }

  let unrealized = 0;
  for (const [tokenId, p] of inv) {
    if (p.shares <= 1e-9) continue;
    const mark = book.priceAt(tokenId, endUnix);
    if (mark === null) continue;
    const avg = p.cost / p.shares;
    unrealized += p.shares * (mark - avg);
  }

  const pnlUsd = realized + unrealized;
  const roiPercent = buyNotional > 0 ? (pnlUsd / buyNotional) * 100 : 0;
  return { pnlUsd, roiPercent };
}

export type BuildReportArgs = {
  settings: ResolvedSettings;
  engine: EngineOutput;
  leaderTrades: LeaderTrade[];
  book: PriceBook;
  startUnix: number;
  endUnix: number;
  nowIso: string;
};

export function buildReport(args: BuildReportArgs): BacktestResult {
  const { settings: s, engine, leaderTrades, book, endUnix, nowIso } = args;
  const pf = engine.portfolio;

  const priceAtEnd = (tok: string) => book.priceAt(tok, endUnix);
  const realized = pf.cumulativeRealizedPnl;
  const unrealized = pf.unrealizedPnl(priceAtEnd);
  const totalPnl = realized + unrealized;
  const roiPercent = (totalPnl / s.startingBalanceUsd) * 100;

  const skipBreakdown: Record<string, number> = {};
  for (const sk of engine.skipped) skipBreakdown[sk.reason] = (skipBreakdown[sk.reason] ?? 0) + 1;

  const buyCount = engine.trades.filter((t) => t.side === "BUY").length;
  const winRate = engine.closedTrades > 0 ? (engine.wins / engine.closedTrades) * 100 : 0;

  const leader = computeLeaderPnl(leaderTrades, book, endUnix);

  return {
    targetWallet: s.targetWallet,
    startDate: s.startDate,
    endDate: s.endDate,
    generatedAt: nowIso,

    startingBalanceUsd: round(s.startingBalanceUsd),
    endingBalanceUsd: round(pf.cash),

    realizedPnlUsd: round(realized),
    unrealizedPnlUsd: round(unrealized),
    totalPnlUsd: round(totalPnl),
    roiPercent: round(roiPercent, 2),

    maxDrawdownUsd: round(engine.maxDrawdownUsd),
    maxDrawdownPercent: round(engine.maxDrawdownPercent, 2),

    totalCopiedTrades: engine.trades.length,
    totalSkippedTrades: engine.skipped.length,

    feesPaidUsd: round(pf.cumulativeFees, 4),
    estimatedSlippageUsd: round(pf.cumulativeSlippage, 4),

    winRatePercent: round(winRate, 2),

    leaderRawPnlUsd: round(leader.pnlUsd),
    leaderRoiPercent: round(leader.roiPercent, 2),
    copierVsLeaderDeltaUsd: round(totalPnl - leader.pnlUsd),

    skipReasonBreakdown: skipBreakdown,

    equityCurve: engine.equityCurve,
    openPositions: pf.openSnapshots(priceAtEnd),
    closedPositions: pf.closedSummaries(),
    trades: engine.trades,
    skippedTrades: engine.skipped,

    assumptions: buildAssumptions(s, engine, buyCount),
  };
}

function buildAssumptions(s: ResolvedSettings, engine: EngineOutput, buyCount: number): string[] {
  const a: string[] = [
    "Data sources are public: data-api (leader trades), gamma-api (market meta), clob price-history (marks).",
    `Slippage modeled at ${s.estimatedSlippageBps} bps applied to the leader's signal price on every market fill.`,
    `Fee model: platform ${s.platformFeeBps} bps + Polymarket "${s.polymarketFeeModel}" model.`,
    "Unrealized PnL marks open positions at the last CLOB price at/<= the window end; tokens with no CLOB history are marked at the Gamma outcome price (settled 0/1 for resolved markets).",
    "Copied SELLs mirror the leader's exit fraction (sellShares / leaderInventoryAtSell); if the leader's entry predates the window, the full copied position is exited.",
    `Limit fills are inferred from the price time series (fidelity ${s.priceFidelityMinutes}m), not full order-book depth; sparse data falls back to the leader's fill price.`,
    "Leader baseline PnL excludes fees/slippage and is windowed (pre-window inventory unknown).",
  ];
  if (engine.haltedAtUnix) {
    a.push(`Max-loss halt triggered at ${new Date(engine.haltedAtUnix * 1000).toISOString()}; new BUYs blocked thereafter.`);
  }
  if (buyCount === 0) a.push("No BUYs were copied — review filters/date window if this is unexpected.");
  return a;
}

// ---------------------------------------------------------------------------
// Pretty console summary
// ---------------------------------------------------------------------------

export function formatSummary(r: BacktestResult): string {
  const money = (n: number) => (n >= 0 ? "+$" : "-$") + Math.abs(n).toFixed(2);
  const pct = (n: number) => (n >= 0 ? "+" : "") + n.toFixed(1) + "%";
  const feesSlip = -(r.feesPaidUsd + r.estimatedSlippageUsd);

  const lines = [
    "",
    `  Backtest — ${r.targetWallet}`,
    `  ${r.startDate} → ${r.endDate}`,
    "  " + "-".repeat(44),
    `  Copied Trades:        ${r.totalCopiedTrades}`,
    `  Skipped Trades:       ${r.totalSkippedTrades}`,
    "",
    `  Starting Balance:     $${r.startingBalanceUsd.toFixed(2)}`,
    `  Ending Balance:       $${r.endingBalanceUsd.toFixed(2)}`,
    "",
    `  Realized PnL:         ${money(r.realizedPnlUsd)}`,
    `  Unrealized PnL:       ${money(r.unrealizedPnlUsd)}`,
    `  Total PnL:            ${money(r.totalPnlUsd)}`,
    "",
    `  Fees & Slippage:      ${money(feesSlip)}`,
    `  Max Drawdown:         ${money(-r.maxDrawdownUsd)} (${r.maxDrawdownPercent.toFixed(1)}%)`,
    `  Win Rate:             ${r.winRatePercent.toFixed(1)}%`,
    "",
    `  ROI:                  ${pct(r.roiPercent)}`,
  ];

  if (r.leaderRawPnlUsd !== undefined) {
    lines.push(
      "",
      `  Leader PnL (window):  ${money(r.leaderRawPnlUsd)} (ROI ${pct(r.leaderRoiPercent ?? 0)})`,
      `  Copier vs Leader:     ${money(r.copierVsLeaderDeltaUsd ?? 0)}`
    );
  }

  const skips = Object.entries(r.skipReasonBreakdown).sort((a, b) => b[1] - a[1]);
  if (skips.length) {
    lines.push("", "  Skip reasons:");
    for (const [reason, count] of skips) lines.push(`    ${reason.padEnd(26)} ${count}`);
  }
  lines.push("");
  return lines.join("\n");
}

function round(n: number, dp = 2): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}
