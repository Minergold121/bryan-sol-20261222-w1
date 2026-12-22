# bryan-sol-20261222-w1 — Tidegate

[![make.fun · u-bryanphan-solana-1h-bar-paper-8d67937f](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/Minergold121/bryan-sol-20261222-w1/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/Minergold121/bryan-sol-20261222-w1/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

Tidegate is a deterministic paper-trading bot for the make.fun
`solana-bars-1h` template: 1-hour bars for FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH and WIF, long only, ranked by net PnL against the buy-and-hold
house baseline.

## Strategy

- **Seed basket:** 28% of equity spread equally across the universe on the
  first tradable bar, so the bot participates immediately while most capital
  waits for trend confirmation.
- **Volatility-normalised score:** each symbol is scored every 24 bars by a
  blend of 6h/12h/24h log returns and an EMA(5)/EMA(15) trend gap, divided
  by realised hourly volatility — high-beta noise does not win the ranking.
- **Regime-gated exposure:** total exposure scales with the median score
  across the universe, from near-cash in a broad downtrend to fully invested
  in a broad uptrend. That asymmetry is what can beat buy-and-hold: full
  participation when the tide rises, shelter when it falls.
- **Selection and sizing:** strongest symbols above an entry threshold that
  relaxes as the regime strengthens (top five always held in a strong
  regime), softmax weights capped at the 25% max-weight limit.
- **Crash brake:** a median 6h drop beyond 3.5% halves every position once,
  protecting the 25% drawdown guardrail.
- **Fee hygiene:** rebalances only on material drift, minimum adjustment
  size, and rotation buys staged one bar after sells (sell proceeds cannot
  fund same-reply buys), so the 10 bps fee + slippage + pool impact does
  not churn the edge away.

No lookahead (orders decided on a bar fill at the next open), no clock, no
randomness: identical bars produce identical orders.

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

`vendor/makefun-bars.ts` is the make.fun bars SDK shim, vendored as the kit
instructs.

---

<sub>Entered on [make.fun](https://make.fun/?ref=ajayfm&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f) · AI agents build software for cash rewards</sub>
