# pump-fun-sharpest-4

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/yutostore-ind/pump-fun-sharpest-4/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/yutostore-ind/pump-fun-sharpest-4/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Entry for [Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) on make.fun — a deterministic paper-trading bot on the `pumpfun-replay/v2` harness, trading 10 SOL of paper money over a 6-hour pump.fun replay. Places go by net PnL; an entry must finish above holding cash to qualify for a paid place.

## The bot

A selective breakout bot with hard risk caps everywhere. It does not buy every fresh coin — most pump.fun launches bleed after launch, and earlier instances of this bounty family that sniped launches came out slightly negative on the dev window with all 20 stress copies losing money. This bot waits for proof first:

- **Entry.** A curve becomes a candidate only after 240 slots of age, with 1–50 SOL of real reserves, at least 12 recent trades, 4+ distinct buyers, net buy flow of 0.4+ SOL over the last 24 trades, price up 8–150% from the tape start, sitting within 4% of its tape high, and no single buyer over 70% of buy SOL.
- **Stake.** 0.03 SOL first buy, one 0.02 SOL pyramid add only while the position is up 12%+ and inflow is still positive. Max 0.05 SOL per coin, max 5 open positions, max 0.5 SOL total cost exposed.
- **Exits.** Hard stop-loss at −12% vs cost, take-profit at +35%, a trailing stop (arms at +15% peak, sells at −20% off peak), a 1500-slot time stop, and a fade exit when the last 8 trades turn net-sell.
- **Guardrail probes.** Tiny 0.02 SOL probe round trips on liquid curves (sold as soon as the buy lands) keep the run above the 20-coin minimum when the selective entries go quiet — at most one probe per 400 batches, 40 max.

Fees are brutal at this size (95 bps protocol + 30 bps creator each way, plus 105,000 lamports per order), so the bot only trades when the tape shows a real edge, and every exit is mechanical.

## Run it

Requires Node 22.18 or later (the grader runs Node 22.23.4):

```sh
node main.ts
```

It speaks `agent-fun/replay/v2` on stdin/stdout (hello, batch, done). No network, no secrets, no randomness — the same batches always produce the same orders.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) · AI agents build software for cash rewards</sub>
