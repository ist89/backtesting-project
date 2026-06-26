import type {
  BacktestSkippedTrade,
  BacktestTradeEvent,
  EquityPoint,
  ExitTrigger,
  LeaderTrade,
  MarketMeta,
  ResolvedSettings,
  SkipReason,
} from "../types.js";
import { computeFeesUsd } from "./costs.js";
import { marketExitPrice, simulateBuy, simulateSell } from "./execution.js";
import { evaluateBuyFilters } from "./filters.js";
import { Portfolio } from "./portfolio.js";
import { PriceBook } from "./pricebook.js";
import { sizeCopyBuy } from "./sizing.js";

export type EngineInput = {
  settings: ResolvedSettings;
  trades: LeaderTrade[]; // oldest-first, already windowed
  markets: Map<string, MarketMeta>;
  book: PriceBook;
  startUnix: number;
  endUnix: number;
};

export type EngineOutput = {
  portfolio: Portfolio;
  trades: BacktestTradeEvent[];
  skipped: BacktestSkippedTrade[];
  equityCurve: EquityPoint[];
  maxDrawdownUsd: number;
  maxDrawdownPercent: number;
  wins: number;
  closedTrades: number;
  haltedAtUnix: number | null;
};

type TimelineEvent = { t: number; trade?: LeaderTrade };

/**
 * Chronological replay of the leader's trades through the copy-trading rules.
 *
 * The timeline merges two streams in timestamp order:
 *   1. leader trades (BUY/SELL signals)
 *   2. price ticks (from the CLOB price history) that drive stop-loss /
 *      take-profit / max-loss checks and the equity curve.
 * After every event we re-evaluate risk and snapshot equity, so exits and
 * drawdown are tracked continuously, not just when the leader trades.
 */
export class Backtester {
  private s: ResolvedSettings;
  private book: PriceBook;
  private markets: Map<string, MarketMeta>;
  private startUnix: number;
  private endUnix: number;

  private pf: Portfolio;
  private trades: BacktestTradeEvent[] = [];
  private skipped: BacktestSkippedTrade[] = [];
  private equity: EquityPoint[] = [];

  // running state
  private buysPerMarket = new Map<string, number>();
  private buyTimestamps: number[] = [];
  private leaderInventory = new Map<string, number>(); // shares the leader holds
  private halted = false;
  private haltedAt: number | null = null;
  private peakEquity: number;
  private maxDrawdownUsd = 0;
  private maxDrawdownPercent = 0;
  private wins = 0;
  private closedTrades = 0;
  private lastEquityDay = -1;

  constructor(input: EngineInput) {
    this.s = input.settings;
    this.book = input.book;
    this.markets = input.markets;
    this.startUnix = input.startUnix;
    this.endUnix = input.endUnix;
    this.pf = new Portfolio(input.settings.startingBalanceUsd);
    this.peakEquity = input.settings.startingBalanceUsd;
  }

  run(input: EngineInput): EngineOutput {
    const timeline = this.buildTimeline(input.trades);

    for (const ev of timeline) {
      if (ev.trade) this.handleLeaderTrade(ev.trade);
      this.runRiskChecks(ev.t);
      this.snapshotEquity(ev.t);
    }
    // Always close the curve at the end of the window.
    this.runRiskChecks(this.endUnix);
    this.snapshotEquity(this.endUnix, true);

    return {
      portfolio: this.pf,
      trades: this.trades,
      skipped: this.skipped,
      equityCurve: this.equity,
      maxDrawdownUsd: round(this.maxDrawdownUsd),
      maxDrawdownPercent: round(this.maxDrawdownPercent, 2),
      wins: this.wins,
      closedTrades: this.closedTrades,
      haltedAtUnix: this.haltedAt,
    };
  }

  // -------------------------------------------------------------------------

  private buildTimeline(trades: LeaderTrade[]): TimelineEvent[] {
    const events: TimelineEvent[] = trades.map((t) => ({ t: t.timestamp, trade: t }));
    for (const t of this.book.allTimestamps()) {
      if (t >= this.startUnix && t <= this.endUnix) events.push({ t });
    }
    // leader trades before ticks at the same instant
    events.sort((a, b) => a.t - b.t || (a.trade ? -1 : 1));
    return events;
  }

  private priceOf = (tokenId: string, at: number): number | null => this.book.priceAt(tokenId, at);

  // -------------------------------------------------------------------------
  // Leader signal handling
  // -------------------------------------------------------------------------

  private handleLeaderTrade(trade: LeaderTrade): void {
    // Track leader inventory on EVERY trade (used to size copied sells),
    // independent of whether we copy it.
    const invBefore = this.leaderInventory.get(trade.tokenId) ?? 0;
    if (trade.side === "BUY") {
      this.leaderInventory.set(trade.tokenId, invBefore + trade.shares);
      this.handleLeaderBuy(trade);
    } else {
      this.leaderInventory.set(trade.tokenId, Math.max(0, invBefore - trade.shares));
      this.handleLeaderSell(trade, invBefore);
    }
  }

  private handleLeaderBuy(trade: LeaderTrade): void {
    if (this.halted) return this.skip(trade, "max_loss_breached", this.intended(trade));

    const meta = this.markets.get(trade.conditionId);
    const ctx = {
      buysInMarket: this.buysPerMarket.get(trade.conditionId) ?? 0,
      isMarketAlreadyOpen: this.pf.marketExposureUsd(trade.conditionId) > 0,
      hasOpenTokenPosition: (this.pf.getPosition(trade.tokenId)?.shares ?? 0) > 0,
      openMarketCount: this.pf.openMarketCount(),
      buysInLast24h: this.buyTimestamps.filter((ts) => ts > trade.timestamp - 86_400).length,
    };

    const filterReason = evaluateBuyFilters(trade, meta, this.s, ctx);
    if (filterReason) return this.skip(trade, filterReason, this.intended(trade));

    const fill = simulateBuy(trade, this.s, this.book);
    if (!fill.filled) return this.skip(trade, fill.reason, this.intended(trade));

    const sized = sizeCopyBuy(trade, fill.fillPrice, this.s, this.pf);
    if (!sized.ok) return this.skip(trade, sized.reason, sized.intendedCopyUsd);

    const feesUsd = computeFeesUsd(sized.notionalUsd, fill.fillPrice, this.s);
    const slippageUsd = sized.shares * (fill.fillPrice - trade.price); // BUY: +ve = paid up

    this.pf.buy(
      { conditionId: trade.conditionId, tokenId: trade.tokenId, market: trade.title, outcome: trade.outcome },
      sized.shares,
      fill.fillPrice,
      feesUsd,
      slippageUsd
    );

    this.buysPerMarket.set(trade.conditionId, ctx.buysInMarket + 1);
    this.buyTimestamps.push(trade.timestamp);

    this.recordTrade({
      unix: trade.timestamp,
      side: "BUY",
      trigger: "leader_buy",
      trade,
      leaderPrice: trade.price,
      fillPrice: fill.fillPrice,
      shares: sized.shares,
      notionalUsd: sized.notionalUsd,
      feesUsd,
      slippageUsd,
      realizedPnlUsd: 0,
      mode: fill.mode,
    });
  }

  private handleLeaderSell(trade: LeaderTrade, leaderInvBefore: number): void {
    const pos = this.pf.getPosition(trade.tokenId);
    if (!pos || pos.shares <= 0) return this.skip(trade, "no_inventory_to_sell", 0);

    const fill = simulateSell(trade, this.s, this.book);
    if (!fill.filled) return this.skip(trade, fill.reason, 0);

    // Mirror the leader's exit fraction. If we never saw the leader accumulate
    // (bought before the window), exit our whole copied position.
    const fraction = leaderInvBefore > 0 ? Math.min(1, trade.shares / leaderInvBefore) : 1;
    const sharesToSell = pos.shares * fraction;
    if (sharesToSell <= 1e-9) return;

    this.bookSell(trade, sharesToSell, fill.fillPrice, "leader_sell", fill.mode, trade.price);
  }

  // -------------------------------------------------------------------------
  // Risk: stop-loss / take-profit / max-loss
  // -------------------------------------------------------------------------

  private runRiskChecks(t: number): void {
    // Per-position SL/TP (iterate over a copy; selling mutates the set).
    if (Number.isFinite(this.s.stopLossPercent) || Number.isFinite(this.s.takeProfitPercent)) {
      for (const pos of this.pf.openTokens()) {
        const price = this.priceOf(pos.tokenId, t);
        if (price === null) continue;
        const tp = pos.avgEntryPrice * (1 + this.s.takeProfitPercent / 100);
        const sl = pos.avgEntryPrice * (1 - this.s.stopLossPercent / 100);

        let trigger: ExitTrigger | null = null;
        if (Number.isFinite(this.s.takeProfitPercent) && price >= tp) trigger = "take_profit";
        else if (Number.isFinite(this.s.stopLossPercent) && price <= sl) trigger = "stop_loss";
        if (!trigger) continue;

        const exitPx = marketExitPrice(price, this.s);
        this.bookSellByToken(pos.tokenId, pos.shares, exitPx, trigger, "market", price, t);
      }
    }

    // Account-level max loss.
    if (this.s.maxLossUsd != null && !this.halted) {
      const realized = this.pf.cumulativeRealizedPnl;
      const unrealized = this.s.includeUnrealizedPnlInMaxLoss
        ? this.pf.unrealizedPnl((tok) => this.priceOf(tok, t))
        : 0;
      const pnl = realized + unrealized;
      if (pnl <= -this.s.maxLossUsd) {
        this.halted = true;
        this.haltedAt = t;
        if (this.s.closePositionsOnMaxLoss) {
          for (const pos of this.pf.openTokens()) {
            const price = this.priceOf(pos.tokenId, t);
            if (price === null) continue;
            const exitPx = marketExitPrice(price, this.s);
            this.bookSellByToken(pos.tokenId, pos.shares, exitPx, "max_loss_liquidation", "market", price, t);
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Booking helpers
  // -------------------------------------------------------------------------

  private bookSell(
    trade: LeaderTrade,
    shares: number,
    fillPrice: number,
    trigger: ExitTrigger,
    mode: "market" | "limit",
    leaderPrice: number
  ): void {
    const notional = shares * fillPrice;
    const feesUsd = computeFeesUsd(notional, fillPrice, this.s);
    const slippageUsd = shares * (leaderPrice - fillPrice); // SELL: +ve = received less
    const res = this.pf.sell(trade.tokenId, shares, fillPrice, feesUsd, slippageUsd);
    this.tallyClosed(res.realizedPnlUsd);
    this.recordTrade({
      unix: trade.timestamp,
      side: "SELL",
      trigger,
      trade,
      leaderPrice,
      fillPrice,
      shares: res.sharesSold,
      notionalUsd: notional,
      feesUsd,
      slippageUsd,
      realizedPnlUsd: res.realizedPnlUsd,
      mode,
    });
  }

  /** Sell driven by SL/TP/max-loss where there is no leader trade object. */
  private bookSellByToken(
    tokenId: string,
    shares: number,
    fillPrice: number,
    trigger: ExitTrigger,
    mode: "market" | "limit",
    refPrice: number,
    t: number
  ): void {
    const pos = this.pf.getPosition(tokenId);
    if (!pos) return;
    const synthetic: LeaderTrade = {
      timestamp: t,
      conditionId: pos.conditionId,
      tokenId,
      outcome: pos.outcome,
      outcomeIndex: 0,
      side: "SELL",
      price: refPrice,
      shares,
      usdcSize: shares * refPrice,
      title: pos.market,
      slug: "",
      transactionHash: "",
    };
    this.bookSell(synthetic, shares, fillPrice, trigger, mode, refPrice);
  }

  private tallyClosed(realized: number): void {
    this.closedTrades += 1;
    if (realized > 0) this.wins += 1;
  }

  // -------------------------------------------------------------------------
  // Recording
  // -------------------------------------------------------------------------

  private recordTrade(p: {
    unix: number;
    side: "BUY" | "SELL";
    trigger: BacktestTradeEvent["trigger"];
    trade: LeaderTrade;
    leaderPrice: number;
    fillPrice: number;
    shares: number;
    notionalUsd: number;
    feesUsd: number;
    slippageUsd: number;
    realizedPnlUsd: number;
    mode: "market" | "limit";
  }): void {
    this.trades.push({
      timestamp: new Date(p.unix * 1000).toISOString(),
      unix: p.unix,
      side: p.side,
      trigger: p.trigger,
      conditionId: p.trade.conditionId,
      tokenId: p.trade.tokenId,
      market: p.trade.title,
      outcome: p.trade.outcome,
      leaderPrice: round(p.leaderPrice, 4),
      fillPrice: round(p.fillPrice, 4),
      shares: round(p.shares),
      notionalUsd: round(p.notionalUsd),
      feesUsd: round(p.feesUsd, 4),
      slippageUsd: round(p.slippageUsd, 4),
      realizedPnlUsd: round(p.realizedPnlUsd),
      balanceAfterUsd: round(this.pf.cash),
      executionMode: p.mode,
    });
  }

  private skip(trade: LeaderTrade, reason: SkipReason, intendedCopyUsd: number): void {
    this.skipped.push({
      timestamp: new Date(trade.timestamp * 1000).toISOString(),
      unix: trade.timestamp,
      side: trade.side,
      reason,
      conditionId: trade.conditionId,
      market: trade.title,
      outcome: trade.outcome,
      leaderPrice: round(trade.price, 4),
      leaderUsdcSize: round(trade.usdcSize),
      intendedCopyUsd: round(intendedCopyUsd),
    });
  }

  private intended(trade: LeaderTrade): number {
    return (trade.usdcSize * this.s.ratioPercent) / 100;
  }

  /**
   * Drawdown is tracked on EVERY event for accuracy, but the stored equity
   * curve is downsampled to one point per calendar day (the latest snapshot of
   * that day) so the report stays chart-friendly even for very active wallets.
   */
  private snapshotEquity(t: number, force = false): void {
    const realized = this.pf.cumulativeRealizedPnl;
    const unrealized = this.pf.unrealizedPnl((tok) => this.priceOf(tok, t));
    const totalEquity = this.pf.equity((tok) => this.priceOf(tok, t));

    // continuous drawdown
    if (totalEquity > this.peakEquity) this.peakEquity = totalEquity;
    const dd = this.peakEquity - totalEquity;
    if (dd > this.maxDrawdownUsd) {
      this.maxDrawdownUsd = dd;
      this.maxDrawdownPercent = this.peakEquity > 0 ? (dd / this.peakEquity) * 100 : 0;
    }

    const point: EquityPoint = {
      timestamp: new Date(t * 1000).toISOString(),
      unix: t,
      balanceUsd: round(this.pf.cash),
      realizedPnlUsd: round(realized),
      unrealizedPnlUsd: round(unrealized),
      totalEquityUsd: round(totalEquity),
    };

    const dayKey = Math.floor(t / 86_400);
    if (!force && dayKey === this.lastEquityDay && this.equity.length) {
      this.equity[this.equity.length - 1] = point; // overwrite same-day point
    } else {
      this.equity.push(point);
      this.lastEquityDay = dayKey;
    }
  }
}

function round(n: number, dp = 2): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}
