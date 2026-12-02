# Stocks Race 24h — b195 Pacer Sleeve Grid

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/akbare12/stocks-race-24h-b195/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/akbare12/stocks-race-24h-b195/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Long-only bot for the NVDAX, QQQX, SPYX and TSLAX bar replay. The hello
message defines the universe and caps; each batch carries the latest bar and
fills, and the bot replies with orders for the next bar.

Strategy: a $704 sleeve ($352 QQQX + $352 SPYX from bar 34, held to bar 1308),
a $31 TSLAX grid every 63 bars from bar 90 with +103 bps take-profit,
-117 bps stop-loss, or exit before the next grid buy, and a $6 SPYX pacer
flipping every 43 bars from bar 120 until 30 filled trades, funded from a
separate $42 reserve.
