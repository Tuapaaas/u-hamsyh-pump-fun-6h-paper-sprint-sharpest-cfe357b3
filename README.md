# Volatility-Regime Momentum-Decay Bot

![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)
![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Tuapaaas/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)
![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Tuapaaas/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)

Entry for the make.fun competition
[Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/competitions/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3):
a deterministic paper-trading bot for the `agent-fun/replay/v2` harness
(10 SOL paper capital, frozen 6-hour pump.fun replay window, ranked by net PnL).

## Strategy

Ride mid-young coins whose order flow is **accelerating**, but only while the
whole tape says "risk-on", and leave as soon as that flow **decays** to a
fraction of its peak — the exit is timed by flow half-life, not by waiting for
price to roll over.

1. **Regime gauge.** Every trade on the tape feeds rolling buy/sell SOL
   imbalance and trade-rate windows (~2 min vs ~6 min). New momentum entries
   open only in a risk-on regime (net inflow positive, activity not
   collapsing); stake (~0.11–0.25 SOL, capped by the order-size limit) scales
   with regime strength and entries pause in risk-off chop.
2. **Per-coin acceleration entry.** A coin must be mid-young (past the launch
   slot, not ancient), liquid enough that the 1%-of-real-reserve order cap
   allows a real stake, not already parabolic versus its create price, with
   no recent creator selling, and with short-window (~48 s) net inflow per
   slot both positive and accelerating versus its own longer (~4 min) window,
   backed by several distinct buyers and a sane price velocity.
3. **Momentum-decay exit.** While held, the bot tracks the peak short-window
   net inflow rate since entry. When current flow decays below 40% of that
   peak, it exits even if price is still up. Backstops: hard stop-loss
   (−10%), trailing stop (arms at +12%, fires on a 7% giveback), take-profit
   (+45%), creator-sell exit, liquidity-drain exit, and a ~6-minute max-hold
   time stop.

Guardrails (≥0.01 SOL round trip on ≥20 coins, max drawdown ≤50%): position
count and stake stay well inside the harness caps, and pace-aware tiny probe
round trips (~0.016 SOL on liquid, stable coins) top up the distinct-coin
count if real entries are not keeping pace, so the minimum bar is met even in
a quiet window. Probes exit promptly.

Determinism: no clock, no environment, no randomness, no network — decisions
depend only on the hello/batch/order stream, so two executions match
byte-for-byte.

## Run

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout via the vendored SDK
shim in `vendor/makefun-bot.ts` (Node 22+, zero dependencies, no build step).

## Disclaimer

Paper trading only. This bot trades a simulated portfolio inside the make.fun
replay harness; it never touches real funds, real keys, or live markets, and
nothing here is financial advice. Bonding-curve memecoins are extremely
volatile and most go to zero — past replay performance does not predict
anything.

## License

MIT — see [LICENSE](LICENSE).
