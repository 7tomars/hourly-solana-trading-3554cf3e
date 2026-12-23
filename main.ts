// Hourly Solana paper-trading bot for agent-fun/bars-replay/v1.
//
// Protocol shape: the harness sends one hello line, then one batch per hourly
// bar; this bot answers every batch with the orders it wants filled at the
// next bar's open. It is deterministic: no clock, no environment, no random.
//
// Strategy, in plain terms:
//   1. Probe: on the first tradable batch, spend half the capital equally
//      across the whole universe. That keeps some exposure if the window
//      opens with a straight rally (where waiting in cash can never beat
//      buy-and-hold), while leaving cash to rotate with.
//   2. Warm-up: hold the probe for the first few bars while price history
//      accumulates; a momentum score built on two bars is mostly noise.
//   3. Score: every symbol gets a trend score from its 18-bar log return,
//      half its 6-bar log return, and the log gap between its fast (6) and
//      slow (18) EMAs. All three horizons agreeing is what we pay for.
//   4. Selection with hysteresis: a held symbol is dropped when its score
//      falls below the exit line or its close breaks 1% under the slow EMA;
//      a new symbol needs a score above the (higher) entry line and must
//      wait out a cooldown after being dropped, so the book does not churn
//      on a symbol hovering at the boundary. At most four symbols are held,
//      each capped at the 25% weight limit, so a strong tape can still be
//      fully invested while a weak tape naturally drains to cash.
//   5. Execution discipline: orders only move a position when it is at
//      least 0.4% of equity away from target (a no-trade band, so fees do
//      not bleed on rounding), sells are emitted before buys, and buys are
//      limited to cash already on hand because sell proceeds from the same
//      reply cannot fund them; the rotation simply completes next bar.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE_FRACTION = 0.5; // share of equity spent on the opening probe
const WARMUP_BARS = 8; // bars to observe before the first rotation
const MOM_LONG = 18; // long momentum lookback, in bars
const MOM_SHORT = 6; // short momentum lookback, in bars
const EMA_FAST = 6;
const EMA_SLOW = 18;
const EMA_FAST_ALPHA = 2 / (EMA_FAST + 1); // smoothing factor, fast EMA
const EMA_SLOW_ALPHA = 2 / (EMA_SLOW + 1); // smoothing factor, slow EMA
const ENTRY_SCORE = 0.015; // score a new symbol must clear to enter
const EXIT_SCORE = -0.01; // score below which a held symbol is dropped
const MAX_HELD = 4; // 4 x 25% weight cap = fully invested when strong
const COOLDOWN_BARS = 12; // bars a dropped symbol must sit out
const BAND_FRACTION = 0.004; // no-trade band as a share of equity
const BUY_SLIPPAGE_BPS = 250; // refuse to chase a gap-up open
const SELL_SLIPPAGE_BPS = 1000; // exits should almost always go through

interface SymbolState {
  closes: number[]; // close prices, rescaled so the first close is 1
  emaFast: number;
  emaSlow: number;
  held: boolean;
  cooldownUntil: number; // first bar index at which re-entry is allowed
}

const symbols = new Map<string, SymbolState>();
let probed = false;
let barIndex = -1;

function stateFor(symbol: string): SymbolState {
  let s = symbols.get(symbol);
  if (s === undefined) {
    s = { closes: [], emaFast: 0, emaSlow: 0, held: false, cooldownUntil: -1 };
    symbols.set(symbol, s);
  }
  return s;
}

function recordClose(s: SymbolState, close: number): void {
  if (s.closes.length === 0) {
    s.closes.push(1);
    s.emaFast = 1;
    s.emaSlow = 1;
    return;
  }
  s.closes.push(close);
  s.emaFast = EMA_FAST_ALPHA * close + (1 - EMA_FAST_ALPHA) * s.emaFast;
  s.emaSlow = EMA_SLOW_ALPHA * close + (1 - EMA_SLOW_ALPHA) * s.emaSlow;
}

// Raw closes arrive at wildly different scales per symbol; keep a per-symbol
// divisor from its first close and store only the normalized series.
const divisors = new Map<string, number>();
function normalizedClose(symbol: string, rawClose: bigint): number {
  let d = divisors.get(symbol);
  if (d === undefined) {
    d = Number(rawClose);
    divisors.set(symbol, d);
  }
  return Number(rawClose) / d;
}

function trendScore(s: SymbolState): number {
  const n = s.closes.length;
  const last = s.closes[n - 1];
  const longBack = s.closes[Math.max(0, n - 1 - MOM_LONG)];
  const shortBack = s.closes[Math.max(0, n - 1 - MOM_SHORT)];
  return (
    Math.log(last / longBack) +
    0.5 * Math.log(last / shortBack) +
    Math.log(s.emaFast / s.emaSlow)
  );
}

await runBars({
  onBatch(state, batch) {
    barIndex += 1;
    for (const bar of batch.bars) {
      recordClose(stateFor(bar.symbol), normalizedClose(bar.symbol, BigInt(bar.c)));
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    const cash = Number(state.cash);
    const minNotional = Number(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];

    // Opening probe: equal slices of PROBE_FRACTION across priced symbols.
    if (!probed) {
      const priced = state.hello.symbols
        .map((s) => s.symbol)
        .filter((symbol) => state.close(symbol) !== null);
      if (priced.length === 0) return [];
      probed = true;
      const slice = Math.floor((equity * PROBE_FRACTION) / priced.length);
      for (const symbol of priced) {
        stateFor(symbol).held = true;
        if (slice >= minNotional) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(slice),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
        }
      }
      return orders;
    }

    if (barIndex < WARMUP_BARS) return [];

    // Score every symbol that has a bar history.
    const scored: { symbol: string; s: SymbolState; score: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const s = stateFor(symbol);
      if (s.closes.length >= 2) scored.push({ symbol, s, score: trendScore(s) });
    }

    // Exits first: weak score or a close through the slow EMA.
    for (const { s, score } of scored) {
      if (!s.held) continue;
      const last = s.closes[s.closes.length - 1];
      if (score < EXIT_SCORE || last < s.emaSlow * 0.99) {
        s.held = false;
        s.cooldownUntil = barIndex + COOLDOWN_BARS;
      }
    }

    // Entries: strongest scores first, respecting the cooldown.
    const candidates = scored
      .filter(({ s, score }) => !s.held && score > ENTRY_SCORE && barIndex >= s.cooldownUntil)
      .sort((a, b) => b.score - a.score);
    let heldCount = scored.filter(({ s }) => s.held).length;
    for (const { s } of candidates) {
      if (heldCount >= MAX_HELD) break;
      s.held = true;
      heldCount += 1;
    }

    // Trim to MAX_HELD by dropping the weakest held symbols (this is what
    // turns the seven-symbol probe into a concentrated book).
    const held = scored.filter(({ s }) => s.held).sort((a, b) => b.score - a.score);
    for (const { s } of held.slice(MAX_HELD)) {
      s.held = false;
      s.cooldownUntil = barIndex + COOLDOWN_BARS;
    }
    const book = held.slice(0, MAX_HELD);

    // Target weight: equal across the book, capped by the weight limit.
    const weightCap = state.hello.caps.max_weight_bps / 10000;
    const targetWeight = book.length === 0 ? 0 : Math.min(weightCap, 1 / book.length);
    const band = equity * BAND_FRACTION;

    // Sells: anything held in the account but not in the book goes to zero;
    // book members above target are trimmed back to it.
    const inBook = new Set(book.map(({ symbol }) => symbol));
    for (const { symbol } of state.hello.symbols) {
      const position = state.positions.get(symbol);
      if (position === undefined || position.qty === 0n) continue;
      const value = Number(state.value(symbol, position.qty));
      const target = inBook.has(symbol) ? targetWeight * equity : 0;
      const excess = value - target;
      if (excess <= band && target > 0) continue;
      if (excess <= 0) continue;
      const fraction = Math.min(1, excess / value);
      const qty = fraction >= 1 ? position.qty : (position.qty * BigInt(Math.floor(fraction * 1e9))) / 1000000000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }

    // Buys: top book members up to target, limited to cash on hand and to
    // the per-symbol weight room the harness allows.
    let cashLeft = cash;
    for (const { symbol } of book) {
      const position = state.positions.get(symbol);
      const value = position === undefined ? 0 : Number(state.value(symbol, position.qty));
      const deficit = targetWeight * equity - value;
      if (deficit <= band) continue;
      const room = Number(state.weightRoom(symbol));
      const spend = Math.floor(Math.min(deficit, room, cashLeft));
      if (spend < minNotional) continue;
      cashLeft -= spend;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(spend),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
