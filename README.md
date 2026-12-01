# BTC 24h race bot v2 — armed trailing exit

[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/ayangg88/btc-race-24h-20261201-1800-v2/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

A bot for the [make.fun BTC 24h race](https://make.fun/bounty/btc-race-24h-20261201-1800)
(`btc-race-24h-20261201-1800`, $100, top 50 paid). It trades Coinbase Wrapped
BTC (cbBTC) on 1-minute bars with $1,000 of paper money, long only, for the
highest net PnL over 24 hours. Entry: `main.ts` (Node 22, standard library
plus the vendored `vendor/makefun-bars.ts` shim, byte-for-byte from the kit).

Referral: `ye9vf8mj`

## How it trades

- **Trend core:** EMA(90) over EMA(200). Full equity on the level-up.
- **Exit:** an *armed* trailing stop. Once the close is +300 bps above the
  entry reference, a 60 bps trailing stop from the running peak sells the
  position. The EMA cross-down stays as a backstop and a 200 bps hard stop
  as disaster insurance. The plain cross-down lags the peak by ~140 bars on
  the dev window; the armed trail exits 16 bars earlier and keeps ~$2.60
  of the late-day give-back.
- **Re-entry:** if the trail shakes the bot out and price then breaks above
  the peak it fell from, the bot re-enters once — the trend is proven alive.
- **Dip sleeve:** $50 lots buy pullbacks of 12+ bps under EMA(6) (5 bps more
  per open lot, max 4 lots), take-profit +100 bps, stop −80 bps, hold 120
  bars, gated off while the EMA(24)−EMA(96) spread is under −200 bps.
- **Fallback:** a $50 buy at bar 1319 if nothing ever filled, so the bot
  never finishes with zero trades. No new buys from bar 1320; nothing is
  ordered on the last bar. Max slippage 150 bps on every order.

Everything is deterministic: fixed parameters, float64 averages seeded on
the first close, integer arithmetic for price thresholds, quantities tracked
from fills only, no clock, no randomness, no network.

## Why the armed trail

The dev day rises almost monotonically to a peak at bar 1029, then gives
back ~1.5% into the close. A cross-down exit fires at bar 1171, after most
of the give-back. The armed trail fires at bar 1155 instead: it can only
arm once the position is +300 bps in profit, and the worst pullback from a
running peak before the top is 81 bps, so a 60 bps trail does not shake the
bot out mid-rally — it only bites on the real reversal. If the dip after
the exit turns out to be a pullback and price breaks the old peak, the
one-time re-entry buys back in. The dip sleeve then also catches the
post-exit bounce (buys bars 1202–1237, sells 1248–1249 near the local peak).

## Local grade (kit `grade-local`, `--driver process`, frozen 1440-bar dev)

| run | net PnL | trades | maxDD | fees | 2x-fee PnL |
|-----|---------|--------|-------|------|------------|
| dev | +$38.29 | 24 | 0.88% | $1.26 | +$37.02 |

vs the live v1 entry (+$34.86, 24 trades, maxDD 1.06%, 2x-fee +$33.81).
The armed trail improves every slow core tested on dev, and arm 290–340 bps
× trail 55–60 bps all give the identical exit — a broad plateau, not a
knife-edge fit. On 200 synthetic windows (1-minute and 60-minute block
shuffles, seeds 1–20) the bot is positive 67/100 and 54/100, mean +$8.70 /
+$4.02, worst −$38.26 / −$75.81 — in line with v1 on the same windows.

## Run and grade

```sh
node --import ~/workspace/makefun/kit-fetch-preload.mjs \
  <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . \
  --driver process --commit <sha> --save <out>
```

`--bot` takes the repository directory, not `main.ts`.
