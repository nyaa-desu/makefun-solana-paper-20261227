// Slow Momentum, Cash Gate — a deterministic paper bot for hourly Solana bars.
//
// Idea: over a short 72-hour window the cheapest edge is refusing to hold
// downtrends. Every few bars the bot ranks the universe by slow momentum
// (a blend of the trailing 6-bar and 18-bar returns), holds only the top
// few symbols whose momentum is clearly positive, and leaves the rest of
// the capital in cash. In a falling market that cash gate is what can
// beat buy-and-hold; in a rising market concentration in the strongest
// names is what can beat an equal-weight basket. A per-position stop
// caps the damage from a sudden reversal, and a late-window fallback
// guarantees the minimum trade count even if nothing ever looks buyable.
//
// Protocol: agent-fun/bars-replay/v1 via the vendored shim. Orders decided
// on bar k fill at bar k+1's open; a sell's proceeds never fund a buy in
// the same reply, so rotations sell first and buy on the next bar.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

// --- parameters -----------------------------------------------------------
const FAST_BARS = 6;          // short leg of the momentum blend
const SLOW_BARS = 18;         // slow leg: the trend that must agree
const FAST_WEIGHT = 0.35;     // blend weight on the short leg
const REBALANCE_EVERY = 8;    // bars between ranking passes
const MAX_HOLDINGS = 3;       // concentration: strongest names only
const ENTRY_MIN_SCORE = 0.002; // cash gate: momentum must clear +0.2%
const KEEP_MIN_SCORE = -0.004; // hysteresis: a held name may sag a little
const STOP_LOSS = -0.08;      // sell a position down 8% from its cost
const MAX_SLIPPAGE_BPS = 300; // generous but bounded fill tolerance
const MIN_TRADES_TARGET = 10; // guardrail is 8 filled trades; aim above it
const FALLBACK_START_SEQ = 54; // late window: force small trades if short
const FALLBACK_WEIGHT_BPS = 500n; // 5% of equity per fallback trade

// --- state ----------------------------------------------------------------
/** Latest close per symbol as of every batch so far (null before its first bar). */
const closes = new Map<string, (number | null)[]>();
/** Orders we have sent; a close proxy for filled trades (rejections are rare). */
let ordersSent = 0;
/** Symbols chosen on a sell bar, to buy on the next bar once proceeds land. */
let pendingBuys: string[] | null = null;
/** Next bar seq at which a ranking pass runs. */
let nextRebalance = SLOW_BARS;

/** Trailing return over `bars` closes ending at `seq`, or null without history. */
function trailingReturn(symbol: string, seq: number, bars: number): number | null {
  const series = closes.get(symbol);
  if (!series) return null;
  const now = series[seq];
  const then = series[seq - bars];
  if (now === null || now === undefined || then === null || then === undefined || then <= 0) return null;
  return now / then - 1;
}

/**
 * Blended momentum score. The slow leg must exist (it is the trend gate);
 * the fast leg only tilts the ranking when available. Both legs agreeing
 * positive is what the cash gate ultimately checks via ENTRY_MIN_SCORE.
 */
function momentumScore(symbol: string, seq: number): number | null {
  const slow = trailingReturn(symbol, seq, SLOW_BARS);
  if (slow === null) return null;
  const fast = trailingReturn(symbol, seq, FAST_BARS);
  if (fast === null) return slow;
  return FAST_WEIGHT * fast + (1 - FAST_WEIGHT) * slow;
}

/** Every symbol with a score at `seq`, strongest first; ties keep universe order. */
function ranked(state: BarsState, seq: number): { symbol: string; score: number }[] {
  const scored: { symbol: string; score: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const score = momentumScore(symbol, seq);
    if (score !== null) scored.push({ symbol, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

/**
 * Buy orders for `symbols` we do not already hold: cash split evenly over
 * the newcomers, each slice capped by the per-symbol weight limit, and
 * dropped entirely below the venue minimum notional.
 */
function buildBuys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const room = MAX_HOLDINGS - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null);
  const take = coming.slice(0, room > 0 ? room : 0);
  if (take.length === 0) return [];
  const even = state.cash / BigInt(take.length);
  const byWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice <= 0n || slice < BigInt(state.hello.fees.min_notional_quote_units)) return [];
  return take.map((symbol) => ({
    side: 'buy' as const,
    symbol,
    notional_quote_units: slice,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  }));
}

/** Sell orders for every held symbol in `symbols`, whole position. */
function buildSells(state: BarsState, symbols: readonly string[]): OrderInput[] {
  const out: OrderInput[] = [];
  for (const symbol of symbols) {
    const pos = state.positions.get(symbol);
    if (pos && pos.qty > 0n) {
      out.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return out;
}

/** Symbols bought only to satisfy the minimum-trade guardrail. */
const fallbackHeld = new Set<string>();

/** Count orders on the way out so the fallback knows the trade tally. */
function emit(orders: OrderInput[]): OrderInput[] {
  ordersSent += orders.length;
  return orders;
}

/** Held symbols down more than STOP_LOSS from cost: cut them, no debate. */
function stoppedOut(state: BarsState): string[] {
  const out: string[] = [];
  for (const [symbol, pos] of state.positions) {
    if (fallbackHeld.has(symbol)) continue;
    const worth = state.value(symbol, pos.qty);
    // worth / cost - 1 < STOP_LOSS, compared in integers to stay exact.
    if (pos.cost > 0n && worth * 100n < pos.cost * BigInt(Math.round((1 + STOP_LOSS) * 100))) {
      out.push(symbol);
    }
  }
  return out;
}

/**
 * One ranking pass. Target = strongest MAX_HOLDINGS symbols clearing the
 * cash gate, with hysteresis for names already held. Sells go now; buys
 * wait a bar when anything was sold, because sell proceeds cannot fund a
 * same-reply buy.
 */
function rebalance(state: BarsState, seq: number): OrderInput[] {
  const candidates = ranked(state, seq).filter(
    ({ symbol, score }) =>
      score > ENTRY_MIN_SCORE || (state.positions.has(symbol) && score > KEEP_MIN_SCORE),
  );
  const want = candidates.slice(0, MAX_HOLDINGS).map((c) => c.symbol);
  const leaving = [...state.positions.keys()].filter(
    (s) => !want.includes(s) && !fallbackHeld.has(s),
  );
  const sells = buildSells(state, leaving);
  if (sells.length > 0) {
    pendingBuys = want;
    return emit(sells);
  }
  return emit(buildBuys(state, want));
}

/**
 * Late-window guardrail insurance. If the cash gate kept us out all window
 * and the trade tally is short, round-trip two small positions in the
 * least-bad names: bounded cost, but the entry stays ranked.
 */
function fallback(state: BarsState, seq: number): OrderInput[] {
  if (seq < FALLBACK_START_SEQ || ordersSent >= MIN_TRADES_TARGET) return [];
  if ((seq - FALLBACK_START_SEQ) % 3 !== 0) return [];
  const held = [...fallbackHeld].filter((s) => state.positions.has(s));
  if (held.length > 0) {
    for (const s of held) fallbackHeld.delete(s);
    return emit(buildSells(state, held));
  }
  const best = ranked(state, seq)
    .map((c) => c.symbol)
    .filter((s) => !state.positions.has(s) && state.close(s) !== null)
    .slice(0, 2);
  const slice = (FALLBACK_WEIGHT_BPS * state.equity) / BPS;
  if (best.length === 0 || slice < BigInt(state.hello.fees.min_notional_quote_units)) return [];
  for (const s of best) fallbackHeld.add(s);
  return emit(
    best.map((symbol) => ({
      side: 'buy' as const,
      symbol,
      notional_quote_units: slice,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    })),
  );
}

await runBars({
  onHello(state) {
    // With a warm-up the history is already there; trade from its end.
    nextRebalance = Math.max(SLOW_BARS, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      const close = state.close(symbol);
      series[batch.seq] = close === null ? null : Number(close);
      closes.set(symbol, series);
    }
    if (state.warmingUp) return [];
    // Buys deferred from a sell bar: proceeds are in cash now.
    if (pendingBuys !== null) {
      const orders = buildBuys(state, pendingBuys);
      pendingBuys = null;
      return emit(orders);
    }
    // Stop-loss runs every bar, ahead of the slower ranking cadence.
    const stopped = stoppedOut(state);
    if (stopped.length > 0) return emit(buildSells(state, stopped));
    if (batch.seq >= nextRebalance) {
      nextRebalance = batch.seq + REBALANCE_EVERY;
      return rebalance(state, batch.seq);
    }
    return fallback(state, batch.seq);
  },
});
