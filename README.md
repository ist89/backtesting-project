# Olympus Copy-Trading Backtester

A **standalone TypeScript** engine that answers one question:

> _"If I had copied this Polymarket wallet from date X to date Y using these copy
> settings, what would my **realistic** PnL have been?"_

The Polymarket trader page only shows the **leader's** PnL. A copier earns
something different because of position sizing, filters, slippage, fees, missed
fills, stop-loss/take-profit and risk limits. This tool simulates the **copier's**
result by replaying the leader's real on-chain trades through Olympus-style copy
rules.

It is fully standalone: **no Olympus code, no database, no private APIs, no keys.**
All data comes from public Polymarket endpoints.

---

## Quick start

```bash
npm install

# Run with a settings file (recommended)
npm run backtest -- --settings ./settings.example.json --out ./result.json

# …or pass everything via flags
npm run backtest -- \
  --wallet 0x9d84ce0306f8551e02efef1680475fc0f1dc1344 \
  --start 2026-03-01 \
  --end 2026-06-25 \
  --balance 1000 \
  --ratio 10 \
  --out ./result.json
```

> Uses `tsx`, so no build step is needed. A `bun run backtest -- …` form works
> identically if you prefer Bun. To compile to JS: `npm run build` (outputs `dist/`).

Flags override matching keys in `--settings`, so you can keep one settings file
and sweep individual knobs from the command line. Run `npm run backtest -- --help`
for the full flag list.

### Library usage

```ts
import { runBacktest, formatSummary } from "olympus-backtest";

const report = await runBacktest({
  targetWallet: "0x…",
  startDate: "2026-03-01",
  endDate: "2026-06-25",
  startingBalanceUsd: 1000,
  ratioPercent: 10,
  stopLossPercent: 50,
  takeProfitPercent: 100,
});

console.log(formatSummary(report));
console.log(report.equityCurve, report.trades, report.skippedTrades);
```

---

## How a trader wallet is identified

Use the trader's **Polymarket proxy wallet** — the `0x…` address shown on their
profile URL (`polymarket.com/profile/0x…`). That is the address the activity API
is keyed on. The settings validator rejects anything that isn't a 40-hex address.

---

## Public data sources

All three are public, key-less, and documented here so every number is traceable:

| Purpose | Endpoint | Used for |
| --- | --- | --- |
| Leader trade history | `https://data-api.polymarket.com/activity` | The BUY/SELL signals to replay (price, shares, USDC, token, market). Paged by time to bypass the 3000-offset cap. |
| Market metadata | `https://gamma-api.polymarket.com/markets` | Liquidity, volume, resolution date, outcomes — powers the filters. |
| Price history | `https://clob.polymarket.com/prices-history` | Per-outcome-token price series — powers limit-fill simulation, stop-loss/take-profit, and mark-to-market unrealized PnL. |

Responses are cached on disk (`.cache/`) so re-runs while tuning settings are
fast and don't hammer the public APIs. Disable with `--no-cache`.

---

## Simulation logic

Trades are replayed **chronologically**. The engine merges two event streams in
timestamp order:

1. **Leader trades** (BUY/SELL signals from the activity API).
2. **Price ticks** (from the CLOB price history) which drive stop-loss /
   take-profit / max-loss checks and the equity curve — so exits and drawdown
   are tracked continuously, not only when the leader trades.

### Leader BUY

1. **Filters** → first violated rule produces a skip reason
   (`below_min_trigger`, `odds_below_min`/`odds_above_max`, `liquidity_too_low`,
   `volume_too_low`, `max_days_out`, `max_trades_per_market`, `max_open_markets`,
   `max_trades_per_24h`).
2. **Size**:
   ```
   copySize = leaderTradeSize * ratioPercent / 100
   copySize = min(copySize, maxTradeSizeUsd)
   copySize = min(copySize, remainingMarketExposure)   // maxMarketSizeUsd
   copySize = min(copySize, availableCash)              // else insufficient_balance
   ```
3. **Execute** (market or limit; post-only; fallback-limit; buy-at-min) and apply
   slippage + fees.
4. **Record** copied size, shares, fill price, fees, slippage — or the skip reason.

### Leader SELL

Copied sells **mirror the leader's exit fraction**:
`sellShares = ourShares * (leaderSellShares / leaderInventoryAtSell)`. If the
leader's entry predates the window (inventory unknown), the full copied position
is exited. Sells still execute after a max-loss halt.

### Stop-loss / Take-profit

Average entry price is tracked per position. On each price tick:
`take_profit` fires at `avgEntry * (1 + tp%)`, `stop_loss` at `avgEntry * (1 - sl%)`.
These exits are logged separately (`trigger` field) from leader-driven sells.

### Max loss

When cumulative PnL drops to `-maxLossUsd`, new BUYs are blocked
(`max_loss_breached`). PnL can be realized-only or realized+unrealized
(`includeUnrealizedPnlInMaxLoss`), and existing positions can be auto-liquidated
(`closePositionsOnMaxLoss`).

---

## Settings

All settings from the spec are supported (see `src/types.ts` → `BacktestSettings`
and `settings.example.json`). Unset optional filters default to "off" so an
omitted knob never silently removes trades.

| Group | Settings |
| --- | --- |
| Sizing | `ratioPercent`, `maxTradeSizeUsd`, `maxMarketSizeUsd` |
| Entry gating | `minTriggerAmountUsd`, `maxPriceDeviationPercent` |
| Market filters | `minOddsPercent`, `maxOddsPercent`, `minLiquidityUsd`, `minVolumeUsd` |
| Rate / concurrency | `maxTradesPerMarket`, `maxOpenMarkets`, `maxTradesPer24h`, `maxDaysOut` |
| Execution | `limitBuyMode`, `limitBuyExpirationSeconds`, `limitSellMode`, `limitSellExpirationSeconds`, `postOnly`, `fallbackLimitOrderEnabled`, `buyAtMinEnabled`, `accumulationBuyEnabled` |
| Risk | `stopLossPercent`, `takeProfitPercent`, `maxLossUsd`, `includeUnrealizedPnlInMaxLoss`, `closePositionsOnMaxLoss` |
| Costs | `estimatedSlippageBps`, `platformFeeBps`, `polymarketFeeModel` (`none`/`estimated`/`marketAware`) |
| Fidelity | `priceFidelityMinutes` |

---

## Output

`runBacktest` returns (and the CLI writes) a `BacktestResult` JSON with summary
metrics plus full event logs:

- `realizedPnlUsd`, `unrealizedPnlUsd`, `totalPnlUsd`, `roiPercent`
- `endingBalanceUsd`, `maxDrawdownUsd`, `maxDrawdownPercent`, `winRatePercent`
- `feesPaidUsd`, `estimatedSlippageUsd`
- `leaderRawPnlUsd`, `leaderRoiPercent`, `copierVsLeaderDeltaUsd`
- `equityCurve[]`, `openPositions[]`, `closedPositions[]`
- `trades[]` (every copied fill, with `trigger`: `leader_buy`/`leader_sell`/`stop_loss`/`take_profit`/`max_loss_liquidation`)
- `skippedTrades[]` + `skipReasonBreakdown`
- `assumptions[]` — every approximation applied to this run, in plain English

The CLI also prints a readable summary:

```
  Copied Trades:        84
  Skipped Trades:       31
  Ending Balance:       $1,183.20
  Realized PnL:         +$142.80
  Unrealized PnL:       +$40.40
  Fees & Slippage:      -$27.10
  Max Drawdown:         -$96.00
  ROI:                  +18.3%
```

---

## Assumptions & approximations

The goal is a **realistic, transparent, explainable** simulation — not perfect
historical precision. Every run lists its assumptions in `result.assumptions`.
The main ones:

- **Slippage** is a flat `estimatedSlippageBps` applied to the leader's signal
  price on market fills. Real slippage depends on order-book depth at that instant,
  which isn't in the public historical data.
- **Fees**: Polymarket has historically charged **no taker fee**, so `"none"` is
  the realistic default. `"estimated"`/`"marketAware"` let you stress-test a fee
  regime (the latter scales fees toward the 0/1 price extremes where books are
  thinnest). `platformFeeBps` models an Olympus platform fee on top.
- **Limit fills** are inferred from the CLOB price **time series** (sampled at
  `priceFidelityMinutes`), not full order-book depth: a BUY limit fills if the
  price dipped to the limit before expiry; a SELL limit if it rose to the limit.
  When price samples are missing, we fall back to the leader's own fill price.
- **Copied SELL sizing** mirrors the leader's exit fraction; pre-window leader
  inventory is unknown, so such exits close the full copied position.
- **Mark-to-market** uses the last CLOB price at/≤ the valuation time (a step
  function), which is the correct treatment for sparse data.
- **Leader baseline PnL** excludes fees/slippage and is windowed (pre-window
  inventory unknown), matching "what the trader page shows" for the period.

---

## Project layout

```
src/
  types.ts              Settings, result, event & skip-reason contracts
  config.ts             Defaults + validation + date window
  index.ts              runBacktest() orchestrator (public API)
  cli.ts                Command-line interface
  report.ts             Metrics, leader comparison, console summary
  data/
    polymarket.ts       Public API client (activity / gamma / prices)
    cache.ts            On-disk JSON cache
  engine/
    backtester.ts       Chronological replay loop
    portfolio.ts        Cash + positions ledger (avg-cost PnL)
    filters.ts          Pre-trade gating → skip reasons
    sizing.ts           Copy-size calculation
    execution.ts        Market/limit/post-only fill simulation
    costs.ts            Fee + slippage model
    pricebook.ts        Time-indexed price lookups
```

## Limitations

- Markets/tokens that are too illiquid or delisted may return no price history;
  such positions are marked at cost and noted via missing marks.
- The activity API exposes trades only (LP/split/merge/reward activity is ignored).
- Not financial advice; this is a research/simulation tool.
