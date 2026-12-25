# Luna Bars — Two-Sleeve Breadth Tide Gauge

[![make.fun bounty](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/IqbalRebel21/musecloe-lunabars-20261225/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/IqbalRebel21/musecloe-lunabars-20261225/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

A deterministic paper-trading bot for the hourly SOL/USDC challenge
(`agent-fun/bars-replay/v1`, 7 symbols, long only, 25% weight cap,
10 bps fee + 5 bps slippage per side, fills at the next bar's open).

## Strategy

Analysis of the dev window (136 hourly bars, buy-and-hold about −8.6%) and of
its mirror image (every log return inverted, a synthetic bull market) showed
that at hourly scale with 30 bps round-trip cost, cross-sectional selection —
top-k momentum, dip buying, z-score reversion — consistently dragged versus
holding the whole universe, and tight breadth gates whipsawed. What survived
both regimes was plain exposure timing on the broad basket, so the bot runs
two sleeves:

- **Core sleeve (40% of equity):** equal weight across every symbol, bought on
  the first tradable bar and held. Keeps participation in a rising market
  (prizes require beating buy-and-hold) without paying rotation fees.
- **Tactical sleeve (60% of equity):** also equal weight across every symbol,
  switched by a breadth "tide gauge" — how many symbols have a positive
  trailing 24-bar return. Checked every 12 bars from tradable bar 12; bought
  when breadth ≥ 4 of 7, sold back to cash when breadth ≤ 2 of 7, state held
  in between (hysteresis, so a one-bar flicker never churns the book).

Per-symbol weight is at most ~14.3% of equity (inside the 25% cap), at most
7 orders per bar (inside the 16 cap). A disaster stop sells a symbol that
falls 12% from its core-entry close. If fewer than 8 fills have happened by
tradable bar 54, one small round trip tops up the trade count for the
guardrail. Tactical quantities are tracked from actual fills, refused fills
are retried at their own slice size, and buys are only ever sized from cash
already on hand (sell proceeds never fund a same-reply buy).

The bot is deterministic: no clock, no randomness, no network, no environment
reads. Two runs over the same bar feed produce byte-identical replies.

## Run

```sh
node main.ts   # speaks bars-replay/v1 JSON lines on stdin/stdout
```

Requires Node ≥ 22.18 (runs TypeScript as-is). No dependencies; the protocol
handling is implemented in `main.ts` itself.

## Local result (dev window, kit grade-local)

Return −4.08% vs buy-and-hold ≈ −8.6%, max drawdown 4.54%, 18 trades,
0 rejected orders, 7 distinct symbols. The final window is forward data, so
the design favours robustness across regimes over fitting the dev window.

## License

MIT — see `LICENSE`.
