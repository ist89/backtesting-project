/**
 * Core type contracts for the Olympus copy-trading backtester.
 *
 * These mirror the assignment spec 1:1 (see README "Settings" / "Output").
 * Everything that crosses a module boundary is defined here so the engine,
 * data layer, CLI and report module share one vocabulary.
 */

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/** Order execution strategy for copied BUY orders. */
export type ExecutionMode = "market" | "limit";

/** How Polymarket trading fees are approximated. */
export type PolymarketFeeModel = "none" | "estimated" | "marketAware";

export type BacktestSettings = {
  // --- identity / window ---
  targetWallet: string;
  startDate: string; // ISO date, e.g. "2026-03-01"
  endDate: string; // ISO date, inclusive end-of-day
  startingBalanceUsd: number;

  // --- position sizing ---
  /** Copy this percent of the leader's USD trade size (e.g. 5 => 5%). */
  ratioPercent: number;
  /** Hard cap on a single copied trade's USD size. */
  maxTradeSizeUsd?: number;
  /** Hard cap on total USD exposure per market (condition). */
  maxMarketSizeUsd?: number;

  // --- entry gating ---
  /** Ignore leader trades smaller than this USD size. */
  minTriggerAmountUsd?: number;
  /** Skip if the slippage-adjusted fill deviates from leader price by > this %. */
  maxPriceDeviationPercent?: number;

  // --- market filters ---
  /** Outcome price floor as a percent, 0..100 (e.g. 10 => price >= 0.10). */
  minOddsPercent?: number;
  /** Outcome price ceiling as a percent, 0..100 (e.g. 90 => price <= 0.90). */
  maxOddsPercent?: number;
  minLiquidityUsd?: number;
  minVolumeUsd?: number;

  // --- rate / concurrency limits ---
  maxTradesPerMarket?: number;
  maxOpenMarkets?: number;
  maxTradesPer24h?: number;
  /** Skip markets resolving more than this many days after the trade. */
  maxDaysOut?: number;

  // --- execution mode ---
  /** Use limit orders for BUYs instead of market orders. */
  limitBuyMode?: boolean;
  limitBuyExpirationSeconds?: number;
  /** Use limit orders for SELLs instead of market orders. */
  limitSellMode?: boolean;
  limitSellExpirationSeconds?: number;
  /** Only post liquidity; cancel/skip if the order would cross the book. */
  postOnly?: boolean;
  /** If a (post-only) market order would cross, fall back to a resting limit. */
  fallbackLimitOrderEnabled?: boolean;

  /** Enter at the lowest price seen in a short window after the signal. */
  buyAtMinEnabled?: boolean;
  /** Allow repeated BUYs in the same market to accumulate a position. */
  accumulationBuyEnabled?: boolean;

  // --- risk: per-position exits ---
  /** Close a position if it drops this percent below average entry. */
  stopLossPercent?: number;
  /** Close a position if it rises this percent above average entry. */
  takeProfitPercent?: number;

  // --- risk: account-level ---
  maxLossUsd?: number;
  includeUnrealizedPnlInMaxLoss?: boolean;
  closePositionsOnMaxLoss?: boolean;

  // --- cost assumptions ---
  estimatedSlippageBps?: number;
  platformFeeBps?: number;
  polymarketFeeModel?: PolymarketFeeModel;

  // --- data fidelity (engine knob, documented assumption) ---
  /** Price-history sampling resolution in minutes used for SL/TP & MTM. */
  priceFidelityMinutes?: number;
};

/** Settings after defaults are applied — every optional knob resolved. */
export type ResolvedSettings = Required<
  Omit<BacktestSettings, "maxTradeSizeUsd" | "maxMarketSizeUsd" | "maxLossUsd">
> & {
  maxTradeSizeUsd: number | null;
  maxMarketSizeUsd: number | null;
  maxLossUsd: number | null;
};

// ---------------------------------------------------------------------------
// Raw leader data (from Polymarket data-api)
// ---------------------------------------------------------------------------

export type Side = "BUY" | "SELL";

/** A single normalized leader trade pulled from the Polymarket activity API. */
export type LeaderTrade = {
  timestamp: number; // unix seconds
  conditionId: string; // market id
  tokenId: string; // ERC1155 outcome token (asset)
  outcome: string; // "Yes" / "No" / candidate name
  outcomeIndex: number;
  side: Side;
  price: number; // per-share, 0..1
  shares: number; // size in shares
  usdcSize: number; // notional USD
  title: string;
  slug: string;
  transactionHash: string;
};

/** Market metadata from the Gamma API, used by filters and mark-to-market. */
export type MarketMeta = {
  conditionId: string;
  question: string;
  slug: string;
  liquidityUsd: number | null;
  volumeUsd: number | null;
  endDate: number | null; // unix seconds
  outcomes: string[];
  outcomePrices: number[];
  closed: boolean;
};

/** A single (timestamp, price) sample for one outcome token. */
export type PricePoint = { t: number; p: number };

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

export type SkipReason =
  | "below_min_trigger"
  | "max_market_size_reached"
  | "price_deviation_too_high"
  | "insufficient_balance"
  | "liquidity_too_low"
  | "volume_too_low"
  | "odds_below_min"
  | "odds_above_max"
  | "max_trades_per_market"
  | "max_open_markets"
  | "max_trades_per_24h"
  | "max_days_out"
  | "limit_order_not_filled"
  | "post_only_would_cross"
  | "max_loss_breached"
  | "no_inventory_to_sell"
  | "outside_date_range";

/** Why a copied exit happened (audit trail). */
export type ExitTrigger = "leader_sell" | "stop_loss" | "take_profit" | "max_loss_liquidation";

export type BacktestTradeEvent = {
  timestamp: string; // ISO
  unix: number;
  side: Side;
  trigger: ExitTrigger | "leader_buy";
  conditionId: string;
  tokenId: string;
  market: string;
  outcome: string;
  leaderPrice: number;
  fillPrice: number;
  shares: number;
  notionalUsd: number;
  feesUsd: number;
  slippageUsd: number;
  /** Realized PnL booked by this event (sells only; 0 for buys). */
  realizedPnlUsd: number;
  /** Account cash balance immediately after this event. */
  balanceAfterUsd: number;
  executionMode: ExecutionMode;
};

export type BacktestSkippedTrade = {
  timestamp: string;
  unix: number;
  side: Side;
  reason: SkipReason;
  conditionId: string;
  market: string;
  outcome: string;
  leaderPrice: number;
  leaderUsdcSize: number;
  /** Size we would have copied had the trade passed (for transparency). */
  intendedCopyUsd: number;
};

export type EquityPoint = {
  timestamp: string;
  unix: number;
  balanceUsd: number; // cash
  realizedPnlUsd: number; // cumulative realized
  unrealizedPnlUsd: number; // marked open positions
  totalEquityUsd: number; // cash + market value of positions
};

export type OpenPositionSnapshot = {
  conditionId: string;
  tokenId: string;
  market: string;
  outcome: string;
  shares: number;
  avgEntryPrice: number;
  costBasisUsd: number;
  markPrice: number | null;
  marketValueUsd: number | null;
  unrealizedPnlUsd: number | null;
};

export type ClosedPositionSummary = {
  conditionId: string;
  tokenId: string;
  market: string;
  outcome: string;
  totalSharesBought: number;
  totalSharesSold: number;
  realizedPnlUsd: number;
  feesUsd: number;
};

export type BacktestResult = {
  targetWallet: string;
  startDate: string;
  endDate: string;
  generatedAt: string;

  startingBalanceUsd: number;
  endingBalanceUsd: number; // cash at end

  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  totalPnlUsd: number;
  roiPercent: number;

  maxDrawdownUsd: number;
  maxDrawdownPercent: number;

  totalCopiedTrades: number;
  totalSkippedTrades: number;

  feesPaidUsd: number;
  estimatedSlippageUsd: number;

  winRatePercent: number;

  leaderRawPnlUsd?: number;
  leaderRoiPercent?: number;
  copierVsLeaderDeltaUsd?: number;

  skipReasonBreakdown: Record<string, number>;

  equityCurve: EquityPoint[];
  openPositions: OpenPositionSnapshot[];
  closedPositions: ClosedPositionSummary[];
  trades: BacktestTradeEvent[];
  skippedTrades: BacktestSkippedTrade[];

  /** Human-readable assumptions/approximations applied to this run. */
  assumptions: string[];
};
