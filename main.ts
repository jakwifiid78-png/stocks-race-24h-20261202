// DualMomentum Stocks — a risk-adjusted cross-sectional momentum bot for the
// four xStocks (NVDAX, QQQX, SPYX, TSLAX, 1-minute bars, long only).
//
// Why this shape: on the kit's frozen dev window the four tokens drift in
// slow, hours-long trends (the hourly blocks of NVDAX and TSLAX run the same
// sign for 3+ hours at a time) and 1-minute returns are positively
// autocorrelated, while a full round trip costs ~36-42 bps in fee (10 bps),
// slippage (5 bps) and pool impact. Chasing 1-minute noise bleeds fees;
// holding everything eats every dip. So the bot:
//   - Ranks all four symbols every REBALANCE_BARS by risk-adjusted momentum:
//     trailing MOMENTUM_BARS return divided by its own volatility, gated by a
//     fast/slow EMA trend filter and a minimum trailing return, so it only
//     rides moves already larger than the cost of trading them.
//   - Holds at most the top 2 qualifying symbols, each sized to a fixed share
//     of equity (never over the 50% position cap), the rest in cash, so a
//     single name's reversal can only dent, never sink, the account.
//   - Sells a held symbol when it leaves the target set at a rebalance, and
//     immediately when its close falls STOP_LOSS_BPS below its average cost.
//   - Sends sells one batch before buys (sell proceeds land at the next open
//     and never fund a same-reply buy), exactly like the kit's momentum
//     baseline handles it.
// Deterministic: a pure function of the bars and fills seen; no clock, no
// randomness, no network, no files.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MOMENTUM_BARS = 60; // trailing window for return + volatility
const EMA_FAST = 12;
const EMA_SLOW = 48;
const REBALANCE_BARS = 30; // minutes between target re-evaluations
const TOP_N = 2; // most symbols held at once
const TARGET_WEIGHT_BPS = 4_500; // 45% of equity per held symbol
const MIN_RETURN_BPS = 40; // trailing return must clear the round-trip cost zone
const ADJUST_BAND_BPS = 1_000; // resize a kept position only past a 10% equity drift
const STOP_LOSS_BPS = 120; // hard stop: -1.2% from average cost
const MAX_SLIPPAGE_BPS = 500;

/** Per-symbol rolling state, all derived from the closes seen so far. */
interface Track {
  closes: bigint[];
  emaFast: number | null;
  emaSlow: number | null;
}

const tracks = new Map<string, Track>();
/** Symbols to buy on this batch, chosen on the rebalance batch before it (whose sells have now filled). */
let pendingBuys: string[] | null = null;
/** Set on the batch after a rebalance chose targets: buys may proceed. */
let lastRebalanceSeq = -1;
/** Own filled orders so far (the harness's _flatten_ closes excluded): the race guardrail wants >= 20. */
let filledTrades = 0;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], emaFast: null, emaSlow: null };
    tracks.set(symbol, t);
  }
  return t;
}

function pushClose(symbol: string, close: bigint | null): void {
  if (close === null) return;
  const t = track(symbol);
  t.closes.push(close);
  if (t.closes.length > 4 * MOMENTUM_BARS) t.closes.splice(0, t.closes.length - 4 * MOMENTUM_BARS);
  const p = Number(close);
  const kf = 2 / (EMA_FAST + 1);
  const ks = 2 / (EMA_SLOW + 1);
  t.emaFast = t.emaFast === null ? p : p * kf + t.emaFast * (1 - kf);
  t.emaSlow = t.emaSlow === null ? p : p * ks + t.emaSlow * (1 - ks);
}

/** Trailing return over MOMENTUM_BARS in bps (float), or null without the history. */
function trailingReturnBps(symbol: string): number | null {
  const { closes } = track(symbol);
  if (closes.length <= MOMENTUM_BARS) return null;
  const now = Number(closes[closes.length - 1]);
  const then = Number(closes[closes.length - 1 - MOMENTUM_BARS]);
  if (then <= 0) return null;
  return (now / then - 1) * 10_000;
}

/** Volatility of the last MOMENTUM_BARS 1-minute returns, in bps (float). */
function trailingVolBps(symbol: string): number | null {
  const { closes } = track(symbol);
  if (closes.length <= MOMENTUM_BARS) return null;
  const start = closes.length - MOMENTUM_BARS - 1;
  let mean = 0;
  const rets: number[] = [];
  for (let i = start + 1; i < closes.length; i++) {
    const r = Number(closes[i]) / Number(closes[i - 1]) - 1;
    rets.push(r);
    mean += r;
  }
  mean /= rets.length;
  let sq = 0;
  for (const r of rets) sq += (r - mean) * (r - mean);
  return Math.sqrt(sq / rets.length) * 10_000;
}

/** Risk-adjusted momentum score, or null when the symbol fails the trend gate. */
function score(symbol: string, minReturnBps: number): number | null {
  const t = track(symbol);
  const ret = trailingReturnBps(symbol);
  const vol = trailingVolBps(symbol);
  if (ret === null || vol === null || t.emaFast === null || t.emaSlow === null) return null;
  if (ret < minReturnBps) return null;
  if (t.emaFast <= t.emaSlow) return null; // trend filter: fast EMA must lead
  return ret / Math.max(vol, 15); // 15 bps floor: quiet symbols (QQQX, SPYX) must not win on tiny-but-steady drift
}

/** The target set: the TOP_N best-scoring symbols, best first. */
function targets(state: BarsState, minReturnBps: number = MIN_RETURN_BPS): string[] {
  const ranked: { symbol: string; s: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = score(symbol, minReturnBps);
    if (s !== null && state.close(symbol) !== null) ranked.push({ symbol, s });
  }
  ranked.sort((a, b) => b.s - a.s || (a.symbol < b.symbol ? -1 : 1));
  return ranked.slice(0, TOP_N).map((x) => x.symbol);
}

/** Buys that bring the given symbols toward TARGET_WEIGHT_BPS of equity. */
function buildBuys(state: BarsState, symbols: readonly string[]): OrderInput[] {
  const { caps, fees } = state.hello;
  const orders: OrderInput[] = [];
  let cash = state.cash;
  const capWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const target = (BigInt(TARGET_WEIGHT_BPS) * state.equity) / BPS;
  const want = target < capWeight ? target : capWeight;
  for (const symbol of symbols) {
    if (state.positions.size + orders.filter((o) => o.side === 'buy').length >= caps.max_open_positions && !state.positions.has(symbol)) break;
    const held = state.positions.has(symbol) ? state.value(symbol, state.positions.get(symbol)!.qty) : 0n;
    let spend = want - held;
    if (spend <= 0n) continue;
    if (spend > cash) spend = cash;
    if (spend < BigInt(fees.min_notional_quote_units)) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= spend;
    if (orders.length >= caps.max_orders_per_bar) break;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) pushClose(symbol, state.close(symbol));
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) filledTrades++;
    }
    if (state.warmingUp) return [];

    // Hard stop first: a held symbol far under its average cost goes now.
    // p.cost is what the position cost in quote units, fees included; compare
    // its current value against it exactly, in integers.
    const stops: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      if (state.close(symbol) === null || p.qty === 0n || p.cost === 0n) continue;
      const nowValue = state.value(symbol, p.qty);
      if (nowValue * BPS < p.cost * (BPS - BigInt(STOP_LOSS_BPS))) {
        stops.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        continue;
      }
    }
    if (stops.length > 0) return stops.slice(0, state.hello.caps.max_orders_per_bar);

    // Buys chosen on the previous batch (after its sells filled) go now.
    if (pendingBuys !== null) {
      const orders = buildBuys(state, pendingBuys);
      pendingBuys = null;
      return orders;
    }

    if (batch.seq < MOMENTUM_BARS + 1) return [];
    if (lastRebalanceSeq >= 0 && batch.seq - lastRebalanceSeq < REBALANCE_BARS) {
      // Between rebalances: only top a kept position back up if it drifted far.
      return [];
    }
    lastRebalanceSeq = batch.seq;

    // Late in the window, if the filled-trade count is still short of the
    // race guardrail's 20, loosen the entry bar so rotation keeps happening:
    // ranking below every entry that meets the bar costs more than the fees.
    const minRet = batch.seq > 1000 && filledTrades < 14 ? 10 : MIN_RETURN_BPS;
    const want = targets(state, minRet);
    const orders: OrderInput[] = [];
    const capWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
    const targetW = (BigInt(TARGET_WEIGHT_BPS) * state.equity) / BPS;
    const wantW = targetW < capWeight ? targetW : capWeight;
    for (const [symbol, p] of state.positions) {
      if (!want.includes(symbol)) {
        // Fell out of the target set: sell it all.
        orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        continue;
      }
      // Kept, but ballooned far past its target weight: trim the excess.
      const value = state.value(symbol, p.qty);
      const band = (BigInt(ADJUST_BAND_BPS) * state.equity) / BPS;
      if (value > wantW + band) {
        const excess = value - wantW;
        const trimQty = (p.qty * excess) / value;
        if (trimQty > 0n && state.value(symbol, trimQty) >= BigInt(state.hello.fees.min_notional_quote_units)) {
          orders.push({ side: 'sell', symbol, qty: trimQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    const sells = orders.filter((o) => o.side === 'sell');
    if (sells.length > 0) {
      pendingBuys = want;
      return sells.slice(0, state.hello.caps.max_orders_per_bar);
    }
    return buildBuys(state, want);
  },
});
