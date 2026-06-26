#!/usr/bin/env -S npx tsx
import { readFileSync, writeFileSync } from "node:fs";
import { runBacktest, formatSummary } from "./index.js";
import type { BacktestSettings } from "./types.js";

/**
 * CLI:
 *   npm run backtest -- --wallet 0x… --start 2026-03-01 --end 2026-06-01 \
 *       --balance 1000 --settings ./settings.json --out ./result.json
 *
 * Flags override matching keys from --settings, so a single settings file can
 * be reused while sweeping individual knobs from the command line.
 */

type Args = Record<string, string | boolean>;

function parseArgs(argv: string[]): Args {
  const args: Args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

const HELP = `
Olympus copy-trading backtester

Usage:
  npm run backtest -- [options]

Required (via flags or --settings file):
  --wallet <0x…>          Target trader's Polymarket proxy wallet
  --start  <YYYY-MM-DD>   Backtest start date
  --end    <YYYY-MM-DD>   Backtest end date (inclusive)
  --balance <usd>         Starting bankroll (alias: --startingBalanceUsd)

Common options:
  --settings <path>       JSON file of BacktestSettings (flags override it)
  --ratio <pct>           Copy ratio percent (alias: --ratioPercent)
  --out <path>            Write full JSON report here (default: ./result.json)
  --no-cache              Disable the on-disk API cache
  --quiet                 Suppress progress logs
  --help                  Show this help

Any BacktestSettings key can be passed as --<key> <value>.
`;

function coerce(v: string): unknown {
  if (v === "true") return true;
  if (v === "false") return false;
  const n = Number(v);
  return v.trim() !== "" && Number.isFinite(n) ? n : v;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }

  let settings: Partial<BacktestSettings> = {};
  if (typeof args.settings === "string") {
    settings = JSON.parse(readFileSync(args.settings, "utf8"));
  }

  // Flag aliases for the most common knobs.
  const alias: Record<string, keyof BacktestSettings> = {
    wallet: "targetWallet",
    start: "startDate",
    end: "endDate",
    balance: "startingBalanceUsd",
    ratio: "ratioPercent",
  };

  const reserved = new Set(["settings", "out", "help", "quiet", "no-cache", "cache"]);
  for (const [k, v] of Object.entries(args)) {
    if (reserved.has(k)) continue;
    const key = (alias[k] ?? k) as keyof BacktestSettings;
    (settings as Record<string, unknown>)[key] = typeof v === "string" ? coerce(v) : v;
  }

  const quiet = Boolean(args.quiet);
  const outPath = typeof args.out === "string" ? args.out : "./result.json";

  try {
    const report = await runBacktest(settings as BacktestSettings, {
      useCache: !args["no-cache"],
      onProgress: quiet ? undefined : (m) => process.stderr.write(m + "\n"),
    });

    writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.log(formatSummary(report));
    console.log(`  Full report written to ${outPath}\n`);
  } catch (err) {
    console.error("\nBacktest failed:\n  " + (err instanceof Error ? err.message : String(err)) + "\n");
    process.exit(1);
  }
}

main();
