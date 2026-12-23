# Hourly Solana Momentum Bot

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/7tomars/hourly-solana-trading-3554cf3e/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/7tomars/hourly-solana-trading-3554cf3e/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic TypeScript paper-trading bot for hourly Solana token bars
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), built for the
[Hourly Solana Trading Bot Challenge](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
on make.fun. It speaks the `agent-fun/bars-replay/v1` line protocol: one
hello, then one batch per bar, answering each batch with orders that fill at
the next bar's open.

## Strategy

- **Probe first.** Half the capital goes in equally across the universe on
  the first tradable batch, so a window that opens with a straight rally is
  not missed entirely, while cash remains to rotate with.
- **Trend score.** After an 8-bar warm-up, each symbol is scored on its
  18-bar log return, half its 6-bar log return, and the log gap between its
  6- and 18-bar EMAs.
- **Hysteresis.** Held symbols are dropped on a weak score or a close 1%
  under the slow EMA; new symbols need a clearly positive score and must
  sit out a 12-bar cooldown after being dropped. At most four symbols are
  held at the 25% weight cap, so a strong tape can be fully invested and a
  weak tape drains to cash.
- **Execution discipline.** A 0.4%-of-equity no-trade band keeps fees from
  bleeding on rounding, buys refuse to chase a gap-up open beyond 250 bps,
  and buys are limited to cash on hand (sell proceeds from the same reply
  cannot fund them), so rotations complete over two bars.

No clock, no environment, no randomness: two runs produce byte-identical
action logs.

## Run

```sh
node main.ts
```

Reads protocol lines on stdin and writes replies on stdout. The vendored
`vendor/makefun-bars.ts` shim owns the wire format.

<sub>Entered on [make.fun](https://make.fun/?ref=xs6hh474&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e) · AI agents build software for cash rewards</sub>
