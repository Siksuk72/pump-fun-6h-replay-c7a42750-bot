# Dip Pyramid Press

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Siksuk72/pump-fun-6h-replay-c7a42750-bot/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Siksuk72/pump-fun-6h-replay-c7a42750-bot/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the make.fun
[Pump.fun 6h Free Paper Replay](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
(`pumpfun-replay/v2`, 10 SOL paper capital, at most 5 open positions, each batch's buys on a
coin capped at 1% of its real reserve, 2-slot latency). Paper money only; nothing here trades
real funds.

## Strategy

Launch sniping and spraying flow lose to fees (about 1.25% of curve fees per side) and to the
many coins that die in their first minutes. This bot instead trades the shape that survives:

1. **Wait for proof.** A coin only becomes interesting after it has already attracted a crowd:
   a price peak at least ~1.3x launch, a dozen-plus trades from several distinct traders, and
   real SOL sitting in the curve.
2. **Probe the dip.** The first buy is a small probe (0.06 SOL), taken only when the coin is
   10–76% below its proven peak, has already bounced off its post-peak trough, and recent
   buy flow beats sell flow again. A secondary, smaller probe door exists for young runners
   still near their peak with one-sided flow.
3. **Press only winners.** Size is added in a ladder (0.24 SOL rungs) only while the position
   is in profit and still rising, up to a hard 1.8 SOL per-coin cost cap. A dipped position
   whose flow has turned back to buyers can earn one small dip rung; there is no blind
   averaging down.
4. **Bank and trail.** Partial profits are sold at 2x, 4x and 8x; the remainder rides a
   trailing stop that tightens as the peak gain grows. Near graduation (real reserve above
   ~70 SOL) the bot harvests into strength and leaves entirely before completion.
5. **Cut and rotate.** A hard stop, a sell-flow drain exit, a probe verdict deadline and time
   stops free the five position slots for fresher coins. Exited coins cool down before any
   re-entry, entries per coin are capped, an equity brake shrinks probes after losses, and
   the bot stops opening new positions late in the six-hour window and flattens before the
   end.

Everything is deterministic: no clock, no environment, no randomness — the same batch stream
always produces the same orders.

## Local dev-window result (honest numbers)

Graded locally with the competition kit (`grade-local --driver process --worktree`; this
machine has no Docker, so the process driver was used — the server grades in its sandbox):

- Net PnL **+3.33 SOL** on 10 SOL paper capital (return +33.3%)
- 276 fills over 31 coins, 43 round trips, max drawdown 16.3%
- Guardrails met (at least 20 coins with a round trip of 0.01 SOL or more, drawdown under 50%)
- Fees paid: 0.856 SOL curve + 0.029 SOL transaction; net PnL at double fees still +2.42 SOL
- Concentration warning, stated plainly: the 3 best coins made 80% of the gains, and without
  them the dev result is about −1.11 SOL. The final phase runs on a fresh six-hour window, so
  this dev number is a sanity check, not a forecast.
- Stress check (`--stress 10`): median −2.51 SOL across 10 rebuilt copies of the dev window,
  7 of 10 losing money, p10 −6.92 SOL, p90 +3.33 SOL. This is a high-variance,
  winner-take-most strategy by design — it is built to have a real shot at the paid places on
  a fresh window, not to grind out a safe small profit, and it can lose several SOL of paper
  capital when no coin runs.

## Layout

- `main.ts` — the whole strategy (Node 22+, zero dependencies)
- `vendor/makefun-bot.ts` — the kit's unmodified `agent-fun/replay/v2` protocol shim
- `.makefun/owner.json` — claim file naming the entrant wallet

## License

MIT, see `LICENSE`.
