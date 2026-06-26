import type { ExecutionMode, LeaderTrade, ResolvedSettings, SkipReason } from "../types.js";
import { applySlippage } from "./costs.js";
import { PriceBook } from "./pricebook.js";

/**
 * Execution simulator. Converts a leader signal into a realistic fill (or a
 * skip) under the configured execution mode. It does NOT size or book the
 * trade — it only answers "would this fill, and at what price?".
 *
 * Approximations (documented): we don't have full historical order-book depth,
 * so limit fills are inferred from the CLOB price *time series*:
 *   - a BUY limit at L fills if the token's price dipped to <= L before expiry
 *   - a SELL limit at L fills if the price rose to >= L before expiry
 *   - "would cross" (post-only) is inferred from the price at signal time
 *   - if no price samples exist in the window we fall back to the leader's own
 *     fill price (the leader's trade is direct evidence that price was tradable)
 */

export type FillResult =
  | { filled: true; fillPrice: number; mode: ExecutionMode }
  | { filled: false; reason: SkipReason };

export function simulateBuy(trade: LeaderTrade, s: ResolvedSettings, book: PriceBook): FillResult {
  // Optional price improvement: enter at the lowest price seen shortly after
  // the signal instead of paying the signal price.
  let reference = trade.price;
  if (s.buyAtMinEnabled) {
    const lo = book.minInWindow(trade.tokenId, trade.timestamp, trade.timestamp + s.limitBuyExpirationSeconds);
    if (lo !== null) reference = Math.min(reference, lo);
  }

  const wantsLimit = s.limitBuyMode;

  // Market path -------------------------------------------------------------
  if (!wantsLimit) {
    if (s.postOnly) {
      // A taker market order always crosses the book.
      if (s.fallbackLimitOrderEnabled) return limitBuy(trade, reference, s, book);
      return { filled: false, reason: "post_only_would_cross" };
    }
    const fillPrice = applySlippage(reference, "BUY", s);
    const deviation = pctDeviation(fillPrice, trade.price);
    if (deviation > s.maxPriceDeviationPercent) return { filled: false, reason: "price_deviation_too_high" };
    return { filled: true, fillPrice, mode: "market" };
  }

  // Limit path --------------------------------------------------------------
  const limit = limitBuy(trade, reference, s, book);
  if (!limit.filled && s.fallbackLimitOrderEnabled) {
    // already a limit; nothing further to fall back to
    return limit;
  }
  return limit;
}

function limitBuy(trade: LeaderTrade, limitPrice: number, s: ResolvedSettings, book: PriceBook): FillResult {
  const from = trade.timestamp;
  const to = trade.timestamp + s.limitBuyExpirationSeconds;
  const lo = book.minInWindow(trade.tokenId, from, to);
  if (lo === null) {
    // No price data in window: trust the leader's fill as evidence of tradability.
    return { filled: true, fillPrice: Math.min(limitPrice, trade.price), mode: "limit" };
  }
  if (lo <= limitPrice + 1e-9) return { filled: true, fillPrice: limitPrice, mode: "limit" };
  return { filled: false, reason: "limit_order_not_filled" };
}

export function simulateSell(trade: LeaderTrade, s: ResolvedSettings, book: PriceBook): FillResult {
  const reference = trade.price;
  const wantsLimit = s.limitSellMode;

  if (!wantsLimit) {
    if (s.postOnly) {
      if (s.fallbackLimitOrderEnabled) return limitSell(trade, reference, s, book);
      return { filled: false, reason: "post_only_would_cross" };
    }
    return { filled: true, fillPrice: applySlippage(reference, "SELL", s), mode: "market" };
  }

  return limitSell(trade, reference, s, book);
}

function limitSell(trade: LeaderTrade, limitPrice: number, s: ResolvedSettings, book: PriceBook): FillResult {
  const from = trade.timestamp;
  const to = trade.timestamp + s.limitSellExpirationSeconds;
  const hi = book.maxInWindow(trade.tokenId, from, to);
  if (hi === null) return { filled: true, fillPrice: Math.max(limitPrice, trade.price), mode: "limit" };
  if (hi >= limitPrice - 1e-9) return { filled: true, fillPrice: limitPrice, mode: "limit" };
  return { filled: false, reason: "limit_order_not_filled" };
}

/** Forced market exit (stop-loss / take-profit / max-loss) at a known price. */
export function marketExitPrice(currentPrice: number, s: ResolvedSettings): number {
  return applySlippage(currentPrice, "SELL", s);
}

function pctDeviation(a: number, b: number): number {
  if (b === 0) return Infinity;
  return (Math.abs(a - b) / b) * 100;
}
