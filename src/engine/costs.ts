import type { ResolvedSettings, Side } from "../types.js";

/**
 * Cost model: fees + slippage. All numbers here are *assumptions* and are
 * surfaced in the report's `assumptions[]` so nothing is hidden.
 *
 * Polymarket has historically charged **no taker trading fee**, so the default
 * `polymarketFeeModel: "none"` is the realistic baseline. The other models let
 * you stress-test how a fee regime would erode copy-trading returns:
 *
 *   - "none"        → 0 bps
 *   - "estimated"   → flat PM_ESTIMATED_FEE_BPS on notional
 *   - "marketAware" → PM_ESTIMATED_FEE_BPS scaled up toward the price extremes,
 *                     reflecting that order books are thinnest (costliest) near
 *                     0 and 1. factor = 1 + 2*|price - 0.5|  (1x at 0.5 → 2x at 0/1)
 *
 * The Olympus `platformFeeBps` is always added on top of the PM model.
 */
export const PM_ESTIMATED_FEE_BPS = 10;

function polymarketFeeBps(price: number, model: ResolvedSettings["polymarketFeeModel"]): number {
  switch (model) {
    case "none":
      return 0;
    case "estimated":
      return PM_ESTIMATED_FEE_BPS;
    case "marketAware": {
      const clamped = Math.min(0.999, Math.max(0.001, price));
      const factor = 1 + 2 * Math.abs(clamped - 0.5);
      return PM_ESTIMATED_FEE_BPS * factor;
    }
  }
}

/** Combined fee rate (as a fraction of notional) for a fill at `price`. */
export function feeRateFraction(price: number, s: ResolvedSettings): number {
  return (s.platformFeeBps + polymarketFeeBps(price, s.polymarketFeeModel)) / 10_000;
}

/** Total fee in USD for a fill of `notionalUsd` at `price`. */
export function computeFeesUsd(notionalUsd: number, price: number, s: ResolvedSettings): number {
  return notionalUsd * feeRateFraction(price, s);
}

/**
 * Apply slippage to a reference price for a taker fill.
 * BUY pays up (worse = higher), SELL receives less (worse = lower).
 * Prices are clamped to the (0,1) probability range.
 */
export function applySlippage(referencePrice: number, side: Side, s: ResolvedSettings): number {
  const slip = s.estimatedSlippageBps / 10_000;
  const raw = side === "BUY" ? referencePrice * (1 + slip) : referencePrice * (1 - slip);
  return Math.min(0.999, Math.max(0.001, raw));
}
