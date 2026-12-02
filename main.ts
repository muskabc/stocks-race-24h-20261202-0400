// Tokenized-stock drift bot for bars-replay/v1, v2.
//
// Dev data showed active 1-minute trend trading loses to fees: every
// house baseline that trades often lost money, buy-and-hold made a
// little. So this bot holds the drift and trades rarely:
//   - Enter each symbol once its 120-bar momentum is positive, equal slots.
//   - Every 90 bars, move a 10% slice from the weakest held symbol to the
//     strongest (by 120-bar momentum), keeping turnover tiny.
//   - Exit a symbol fully only if it closes 1% under its EMA(240); it can
//     re-enter when momentum turns positive again.
// Deterministic: float64 only, no clock, no randomness, no network.

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const MOM_BARS = 120;
const EMA_BARS = 240;
const REBAL_EVERY = 60;
const SLICE_NUM = 1n; // sell 1/40 of the weakest position per rebalance
const SLICE_DEN = 40n;
const MAX_SLIP_BPS = 60;

interface Series {
  ema: number | null;
  closes: number[];
  seen: number;
}

const series = new Map<string, Series>();
let batchCount = 0;
/** Symbol to top up with the cash a slice sale frees at the next open. */
let pendingTopUp: string | null = null;

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { ema: null, closes: [], seen: 0 };
    series.set(symbol, s);
  }
  return s;
}

function push(s: Series, close: number): void {
  if (s.ema === null) s.ema = close;
  else s.ema += (2 / (EMA_BARS + 1)) * (close - s.ema);
  s.closes.push(close);
  if (s.closes.length > MOM_BARS + 2) s.closes.shift();
  s.seen += 1;
}

function momentum(s: Series): number {
  if (s.closes.length < MOM_BARS) return 0;
  const old = s.closes[s.closes.length - MOM_BARS];
  if (old <= 0) return 0;
  return s.closes[s.closes.length - 1] / old - 1;
}

await runBars({
  onBatch(state, batch) {
    batchCount += 1;
    const fresh: string[] = [];
    for (const bar of batch.bars) {
      push(getSeries(bar.symbol), Number(bar.c));
      fresh.push(bar.symbol);
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const maxOrders = caps.max_orders_per_bar;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: (BuyInput | SellInput)[] = [];

    // Full exit on a real trend break: 1% under EMA(240).
    for (const symbol of fresh) {
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const s = getSeries(symbol);
      const close = Number(state.latest.get(symbol)!.c);
      if (s.seen > EMA_BARS && s.ema !== null && close < s.ema * 0.99) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIP_BPS });
      }
    }

    // Entry: positive 120-bar momentum, equal slots of equity.
    const universe = state.hello.symbols.map((x) => x.symbol);
    const slots = Math.max(1, Math.min(universe.length, caps.max_open_positions));
    let budget = state.cash;
    let heldCount = state.positions.size;
    for (const symbol of fresh) {
      if (orders.length >= maxOrders) break;
      if (state.positions.has(symbol)) continue;
      if (heldCount >= slots) break;
      const s = getSeries(symbol);
      if (s.seen < MOM_BARS) continue;
      if (momentum(s) > 0) {
        let size = state.equity / BigInt(slots);
        const cap = (state.equity * BigInt(caps.max_weight_bps)) / 10000n;
        if (cap < size) size = cap;
        if (budget < size) size = budget;
        if (size < minNotional) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIP_BPS });
        budget -= size;
        heldCount += 1;
      }
    }

    // Top up the strongest with cash freed by last rebalance's slice sale.
    if (pendingTopUp !== null && orders.length < maxOrders && fresh.includes(pendingTopUp)) {
      const cap = (state.equity * BigInt(caps.max_weight_bps)) / 10000n;
      const heldNow = state.positions.get(pendingTopUp);
      const heldValue = heldNow === undefined ? 0n : state.value(pendingTopUp, heldNow.qty);
      let size = state.cash;
      if (cap - heldValue < size) size = cap - heldValue;
      if (size >= minNotional && size > 0n) {
        orders.push({ side: 'buy', symbol: pendingTopUp, notional_quote_units: size, max_slippage_bps: MAX_SLIP_BPS });
      }
      pendingTopUp = null;
    }

    // Periodic slice rebalance: weakest held -> strongest, 10% at a time.
    if (batchCount % REBAL_EVERY === 0 && orders.length + 2 <= maxOrders) {
      const heldSyms = [...state.positions.keys()].filter((x) => fresh.includes(x));
      if (heldSyms.length >= 2) {
        let weakest = heldSyms[0];
        let strongest = heldSyms[0];
        for (const sym of heldSyms) {
          if (momentum(getSeries(sym)) < momentum(getSeries(weakest))) weakest = sym;
          if (momentum(getSeries(sym)) > momentum(getSeries(strongest))) strongest = sym;
        }
        if (weakest !== strongest) {
          const held = state.positions.get(weakest)!;
          const sliceQty = (held.qty * SLICE_NUM) / SLICE_DEN;
          const sliceValue = state.value(weakest, sliceQty);
          if (sliceQty > 0n && sliceValue >= minNotional) {
            orders.push({ side: 'sell', symbol: weakest, qty: sliceQty, max_slippage_bps: MAX_SLIP_BPS });
            pendingTopUp = strongest;
          }
        }
      }
    }
    return orders.slice(0, maxOrders);
  },
});
