// Stocks race bot: hello defines the NVDAX/QQQX/SPYX/TSLAX universe, each batch
// carries one bar per symbol plus fills, and the reply carries orders for the next bar.
// Long-only sleeve + TSLAX grid + small SPYX pacer, $1,000 start, 50% weight cap,
// at most 16 orders per reply (this bot sends at most 4).
import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

const MIC = 1_000_000n;
const BUY_SLIP_BPS = 60;
const SELL_SLIP_BPS = 120;
const MIN_NOTIONAL = 1n * MIC;

// Sleeve: $704 total, $352 QQQX + $352 SPYX decided on bar 34, held to bar 1308.
const SLEEVE_BAR = 34;
const SLEEVE_EXIT_BAR = 1308;
const SLEEVE_LEG = 352n * MIC;

// Grid: $31 TSLAX every 63 bars from bar 90, only when empty; exit on
// +103 bps take-profit, -117 bps stop-loss, or just before the next grid buy.
const GRID_NOTIONAL = 31n * MIC;
const GRID_START = 90;
const GRID_STEP = 63;
const GRID_TP_BPS = 103n;
const GRID_SL_BPS = -117n;

// Pacer: $6 SPYX flips every 43 bars from bar 120 until 30 filled trades,
// funded from a separate $42 reserve that sleeve/grid buys may not touch.
const PACER_NOTIONAL = 6n * MIC;
const PACER_START = 120;
const PACER_STEP = 43;
const PACER_FILLED_TARGET = 30;
const RESERVE = 42n * MIC;

type PendingKind =
  | 'sleeve-qqqx'
  | 'sleeve-spyx'
  | 'exit-qqqx'
  | 'exit-spyx'
  | 'grid-buy'
  | 'grid-sell'
  | 'pacer-buy'
  | 'pacer-sell';

interface Pending {
  kind: PendingKind;
  cycle: number;
}

let filledCount = 0;
let sleeveQqqxQty = 0n;
let sleeveSpyQty = 0n;
let sleeveQqqxSpent = 0n;
let sleeveSpySpent = 0n;
let pacerQty = 0n;
let pacerNextBar = PACER_START;
let gridFilledCycle = -1;
let gridEntryCycle = -1;
const pending = new Map<string, Pending>();

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.seq - state.warmupBars;

    for (const fill of batch.fills) {
      const info = pending.get(fill.client_id);
      if (info !== undefined) pending.delete(fill.client_id);
      if (fill.status !== 'filled') {
        if (info?.kind === 'pacer-buy' || info?.kind === 'pacer-sell') {
          pacerNextBar = bar;
        }
        continue;
      }
      filledCount += 1;
      const qty = BigInt(fill.qty);
      const notional = BigInt(fill.notional_quote_units);
      if (info?.kind === 'sleeve-qqqx') {
        sleeveQqqxQty += qty;
        sleeveQqqxSpent += notional;
      } else if (info?.kind === 'sleeve-spyx') {
        sleeveSpyQty += qty;
        sleeveSpySpent += notional;
      } else if (info?.kind === 'exit-qqqx') {
        sleeveQqqxQty = sleeveQqqxQty > qty ? sleeveQqqxQty - qty : 0n;
      } else if (info?.kind === 'exit-spyx') {
        sleeveSpyQty = sleeveSpyQty > qty ? sleeveSpyQty - qty : 0n;
      } else if (info?.kind === 'grid-buy') {
        gridFilledCycle = info.cycle;
        gridEntryCycle = info.cycle;
      } else if (info?.kind === 'pacer-buy') {
        pacerQty += qty;
      } else if (info?.kind === 'pacer-sell') {
        pacerQty = pacerQty > qty ? pacerQty - qty : 0n;
      }
    }

    if (state.warmingUp || bar < 0) return [];

    const orders: OrderInput[] = [];
    let spentThisReply = 0n;
    let spentNonPacer = 0n;
    const spentBySymbol = new Map<string, bigint>();

    const hasPending = (kind: PendingKind): boolean => {
      for (const info of pending.values()) if (info.kind === kind) return true;
      return false;
    };

    const buy = (
      symbol: string,
      desired: bigint,
      kind: PendingKind,
      cycle: number,
      useReserve: boolean,
    ): boolean => {
      // No fresh grid/pacer position in the last 20 bars: it could only be
      // flattened at the end, paying fees for almost no holding time.
      if ((kind === 'grid-buy' || kind === 'pacer-buy') && bar > 1420) return false;
      if (desired < MIN_NOTIONAL || hasPending(kind)) return false;
      const weightRoom = state.weightRoom(symbol) - (spentBySymbol.get(symbol) ?? 0n);
      let amount = minBig(desired, weightRoom);
      amount = minBig(amount, state.cash - spentThisReply);
      if (!useReserve) {
        amount = minBig(amount, state.cash - RESERVE - spentNonPacer);
      }
      if (amount < MIN_NOTIONAL) return false;
      const clientId = `b${bar}-${kind}`;
      pending.set(clientId, { kind, cycle });
      spentThisReply += amount;
      if (!useReserve) spentNonPacer += amount;
      spentBySymbol.set(symbol, (spentBySymbol.get(symbol) ?? 0n) + amount);
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: amount,
        max_slippage_bps: BUY_SLIP_BPS,
        client_id: clientId,
      });
      return true;
    };

    const sell = (symbol: string, qty: bigint, kind: PendingKind): boolean => {
      if (qty <= 0n || hasPending(kind)) return false;
      const clientId = `b${bar}-${kind}`;
      pending.set(clientId, { kind, cycle: -1 });
      orders.push({
        side: 'sell',
        symbol,
        qty,
        max_slippage_bps: SELL_SLIP_BPS,
        client_id: clientId,
      });
      return true;
    };

    // Sleeve entry and exit. SPYX sleeve quantity is tracked from its own
    // fills so the exit never sells the pacer's separate SPYX lot.
    if (bar >= SLEEVE_EXIT_BAR) {
      const qqqxHeld = state.positions.get('QQQX')?.qty ?? 0n;
      sell('QQQX', sleeveQqqxQty > 0n ? sleeveQqqxQty : qqqxHeld, 'exit-qqqx');
      sell('SPYX', sleeveSpyQty, 'exit-spyx');
    } else if (bar >= SLEEVE_BAR) {
      buy('QQQX', SLEEVE_LEG - sleeveQqqxSpent, 'sleeve-qqqx', -1, false);
      buy('SPYX', SLEEVE_LEG - sleeveSpySpent, 'sleeve-spyx', -1, false);
    }

    // TSLAX grid: one position at a time, full-quantity exit.
    const gridHeld = state.positions.get('TSLAX');
    if (gridHeld !== undefined && gridHeld.qty > 0n) {
      const value = state.value('TSLAX', gridHeld.qty);
      const diffTimesBps = (value - gridHeld.cost) * 10_000n;
      const takeProfit = gridHeld.cost > 0n && diffTimesBps >= GRID_TP_BPS * gridHeld.cost;
      const stopLoss = gridHeld.cost > 0n && diffTimesBps <= GRID_SL_BPS * gridHeld.cost;
      const nextBuyBar = GRID_START + GRID_STEP * (gridEntryCycle + 1);
      const beforeNextBuy = gridEntryCycle >= 0 && bar >= nextBuyBar - 1;
      if (takeProfit || stopLoss || beforeNextBuy) {
        sell('TSLAX', gridHeld.qty, 'grid-sell');
      }
    } else if (bar >= GRID_START) {
      const cycle = Math.floor((bar - GRID_START) / GRID_STEP);
      if (gridFilledCycle !== cycle) {
        buy('TSLAX', GRID_NOTIONAL, 'grid-buy', cycle, false);
      }
    }

    // SPYX pacer: alternating $6 buy / full pacer-lot sell flips. New pacer
    // buys stop once 30 trades have filled; a held pacer lot still sells.
    if (bar >= pacerNextBar && !hasPending('pacer-buy') && !hasPending('pacer-sell')) {
      if (pacerQty > 0n) {
        const spyHeld = state.positions.get('SPYX')?.qty ?? 0n;
        const qty = minBig(pacerQty, spyHeld);
        if (sell('SPYX', qty, 'pacer-sell')) pacerNextBar = bar + PACER_STEP;
        else pacerNextBar = bar + 1;
      } else if (filledCount < PACER_FILLED_TARGET) {
        if (buy('SPYX', PACER_NOTIONAL, 'pacer-buy', -1, true)) {
          pacerNextBar = bar + PACER_STEP;
        } else {
          pacerNextBar = bar + 1;
        }
      }
    }

    return orders.slice(0, 16);
  },
});
