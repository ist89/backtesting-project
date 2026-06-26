import type { ClosedPositionSummary, OpenPositionSnapshot } from "../types.js";

export type Position = {
  conditionId: string;
  tokenId: string;
  market: string;
  outcome: string;
  shares: number;
  /** Weighted-average entry price across all open shares. */
  avgEntryPrice: number;
  /** shares * avgEntryPrice (cost still on the books). */
  costBasisUsd: number;
  feesUsd: number;
  totalSharesBought: number;
  totalSharesSold: number;
  realizedPnlUsd: number;
};

export type SellOutcome = { realizedPnlUsd: number; proceedsUsd: number; sharesSold: number };

/**
 * Pure accounting ledger: cash + per-token positions with weighted-average
 * cost basis. Knows nothing about strategy/filters — only money in/out.
 */
export class Portfolio {
  cash: number;
  readonly startingCash: number;
  cumulativeRealizedPnl = 0;
  cumulativeFees = 0;
  cumulativeSlippage = 0;

  private positions = new Map<string, Position>(); // key = tokenId
  private closed = new Map<string, Position>(); // tokens fully exited at least once

  constructor(startingCash: number) {
    this.cash = startingCash;
    this.startingCash = startingCash;
  }

  getPosition(tokenId: string): Position | undefined {
    return this.positions.get(tokenId);
  }

  openTokens(): Position[] {
    return [...this.positions.values()].filter((p) => p.shares > 1e-9);
  }

  /** Number of distinct markets (conditions) currently held. */
  openMarketCount(): number {
    return new Set(this.openTokens().map((p) => p.conditionId)).size;
  }

  /** Current USD exposure (cost basis) in a given market/condition. */
  marketExposureUsd(conditionId: string): number {
    let sum = 0;
    for (const p of this.openTokens()) if (p.conditionId === conditionId) sum += p.shares * p.avgEntryPrice;
    return sum;
  }

  buy(
    meta: { conditionId: string; tokenId: string; market: string; outcome: string },
    shares: number,
    fillPrice: number,
    feesUsd: number,
    slippageUsd: number
  ): void {
    let pos = this.positions.get(meta.tokenId);
    if (!pos) {
      pos = {
        ...meta,
        shares: 0,
        avgEntryPrice: 0,
        costBasisUsd: 0,
        feesUsd: 0,
        totalSharesBought: 0,
        totalSharesSold: 0,
        realizedPnlUsd: 0,
      };
      this.positions.set(meta.tokenId, pos);
    }
    const addedCost = shares * fillPrice;
    pos.costBasisUsd += addedCost;
    pos.shares += shares;
    pos.avgEntryPrice = pos.shares > 0 ? pos.costBasisUsd / pos.shares : 0;
    pos.totalSharesBought += shares;
    pos.feesUsd += feesUsd;

    this.cash -= addedCost + feesUsd;
    this.cumulativeFees += feesUsd;
    this.cumulativeSlippage += slippageUsd;
  }

  /** Sell `shares` of a held token. Books realized PnL vs avg entry. */
  sell(tokenId: string, shares: number, fillPrice: number, feesUsd: number, slippageUsd: number): SellOutcome {
    const pos = this.positions.get(tokenId);
    if (!pos || pos.shares <= 0) return { realizedPnlUsd: 0, proceedsUsd: 0, sharesSold: 0 };

    const sellShares = Math.min(shares, pos.shares);
    const proceeds = sellShares * fillPrice;
    const costOut = sellShares * pos.avgEntryPrice;
    const realized = proceeds - costOut - feesUsd;

    pos.shares -= sellShares;
    pos.costBasisUsd -= costOut;
    pos.totalSharesSold += sellShares;
    pos.feesUsd += feesUsd;
    pos.realizedPnlUsd += realized;
    if (pos.shares <= 1e-9) {
      pos.shares = 0;
      pos.costBasisUsd = 0;
    }

    this.cash += proceeds - feesUsd;
    this.cumulativeRealizedPnl += realized;
    this.cumulativeFees += feesUsd;
    this.cumulativeSlippage += slippageUsd;

    // mirror into closed-history so fully-exited positions are still reported
    this.closed.set(tokenId, pos);
    return { realizedPnlUsd: realized, proceedsUsd: proceeds, sharesSold: sellShares };
  }

  /** Sum of shares*(mark - avgEntry) for all open positions. */
  unrealizedPnl(priceOf: (tokenId: string) => number | null): number {
    let sum = 0;
    for (const p of this.openTokens()) {
      const mark = priceOf(p.tokenId);
      if (mark === null) continue;
      sum += p.shares * (mark - p.avgEntryPrice);
    }
    return sum;
  }

  /** Total account equity = cash + marked value of open positions. */
  equity(priceOf: (tokenId: string) => number | null): number {
    let value = this.cash;
    for (const p of this.openTokens()) {
      const mark = priceOf(p.tokenId);
      value += p.shares * (mark ?? p.avgEntryPrice); // fall back to cost if unpriced
    }
    return value;
  }

  openSnapshots(priceOf: (tokenId: string) => number | null): OpenPositionSnapshot[] {
    return this.openTokens().map((p) => {
      const mark = priceOf(p.tokenId);
      const marketValue = mark === null ? null : p.shares * mark;
      return {
        conditionId: p.conditionId,
        tokenId: p.tokenId,
        market: p.market,
        outcome: p.outcome,
        shares: round(p.shares),
        avgEntryPrice: round(p.avgEntryPrice, 4),
        costBasisUsd: round(p.shares * p.avgEntryPrice),
        markPrice: mark === null ? null : round(mark, 4),
        marketValueUsd: marketValue === null ? null : round(marketValue),
        unrealizedPnlUsd: mark === null ? null : round(p.shares * (mark - p.avgEntryPrice)),
      };
    });
  }

  closedSummaries(): ClosedPositionSummary[] {
    const all = new Map<string, Position>();
    for (const [k, v] of this.closed) all.set(k, v);
    return [...all.values()]
      .filter((p) => p.totalSharesSold > 0)
      .map((p) => ({
        conditionId: p.conditionId,
        tokenId: p.tokenId,
        market: p.market,
        outcome: p.outcome,
        totalSharesBought: round(p.totalSharesBought),
        totalSharesSold: round(p.totalSharesSold),
        realizedPnlUsd: round(p.realizedPnlUsd),
        feesUsd: round(p.feesUsd),
      }));
  }
}

function round(n: number, dp = 2): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}
