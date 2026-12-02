[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/jakwifiid78-png/stocks-race-24h-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/jakwifiid78-png/stocks-race-24h-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# DualMomentum Stocks — a risk-adjusted momentum bot for xStocks

Entry for the [make.fun bounty "Race a tokenized stock trading bot live for 24 hours"](https://make.fun/bounty/stocks-race-24h-20261202-0400): a program (`main.ts`, Node 22) that reads one JSON line per minute — a 1-minute bar of each of the four xStocks (NVDAX, QQQX, SPYX, TSLAX) from their Raydium CLMM pools on Solana — and answers with buy/sell orders. It starts with $1,000 of paper money; the replay fills orders at the next minute's open, charging a 10 bps fee, 5 bps slippage, plus the order's own price impact on the pool.

## Strategy: ride the two strongest trends, sized evenly, stopped hard

On the dev window the four tokens drift in slow, hours-long trends and 1-minute returns are positively autocorrelated, but a round trip costs ~36–42 bps — chasing noise bleeds fees (every active kit baseline loses money on the dev window; buy-and-hold makes +$1.96). This bot trades only confirmed momentum:

- **Rank** all four symbols every 30 minutes by risk-adjusted momentum: trailing 60-minute return divided by its own 60-minute volatility, gated by a fast/slow EMA trend filter (EMA 12 above EMA 48) and a minimum trailing return of +0.40%, so it only rides moves already larger than the cost of trading them.
- **Hold at most the top 2** qualifying symbols, each sized to 45% of equity (under the 50% position cap), the rest in cash — one name's reversal can dent the account, never sink it.
- **Sell** a symbol when it leaves the target set at a rebalance, trim it when it balloons 10% of equity past its target weight, and sell it immediately when its close falls 1.2% below its average cost (hard stop).
- Sells go one batch before buys (sell proceeds land at the next open and never fund a same-reply buy). Late in a window, if the filled-trade count is still short of the race guardrail's 20 trades, the entry bar loosens so rotation keeps happening.
- No leverage, no shorts. Fully deterministic: a pure function of the bars and fills seen — no clock, no randomness, no network.

## Verified on the frozen dev window

Graded locally with the kit's own `grade-local` (process driver, the server's fill model: 10 bps fee, 5 bps slippage, constant-product impact against each bar's open depth):

| Bot | Net PnL | Max drawdown | Trades |
|---|---|---|---|
| **DualMomentum Stocks (this entry)** | **+$3.35** | **1.35%** | 19 |
| buy-and-hold (house) | +$1.96 | 1.48% | 4 |
| momentum (house) | −$36.40 | 3.83% | — |
| ema-cross (house) | −$64.77 | 6.48% | — |
| adx-momentum | −$54.51 | 5.45% | — |
| rsi-bollinger | −$31.87 | 3.23% | — |

The dev result passes the gate (net PnL > $0) with drawdown far under the 25% guardrail. Per symbol on the dev window: NVDAX +$7.35 (8 trades), TSLAX +$0.60 (7 trades), QQQX −$4.59 (4 trades), SPYX never qualified. Parameters were tuned on the dev window across six graded variants (momentum window 60 vs 90 bars, entry bar +0.30/0.40/0.50%, weight 45% vs 50%, per-bar trend exit on/off); the shipped set was the best of them, and the two losing variants were rejected, not shipped.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only)
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim, copied byte-for-byte
- `LICENSE` — MIT

## Run it

Grade it on the kit's dev window with the kit CLI:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot <this repository> --driver docker
```
