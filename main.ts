// STOCKS QUANT — momentum bot for make.fun Stocks Race 24h.
// Trades the four xStocks (NVDAX, QQQX, SPYX, TSLAX) against USDC, one
// bar (one minute) at a time, through the agent-fun/bars-replay/v1 protocol.
// The harness sends a hello, then one batch per bar, then done; the bot
// answers every batch with exactly one reply carrying its orders.
//
// Idea (robust, not fitted to one day): stocks trend for hours, not minutes.
// Once an hour the bot scores each asset on its own momentum — the trailing
// 60-minute return plus half the trailing 240-minute return — and treats
// each asset independently: buy when its score is clearly positive
// (above +25 bps), sell when it turns negative, sit in cash otherwise, so
// a falling market costs nothing. A full round trip pays ~42 bps in fees,
// slippage and impact, so entries need a real move behind them and
// positions are cut fast (-100 bps vs cost) when they turn against us.
//
// Two habits keep the bot trading often enough for the race's 20-trade
// guardrail while staying profitable: fresh entries scale in over three
// bars (a third at once, a third on each of the next two bars while
// momentum still holds), which confirms the move before full size; and
// winners are trimmed back to target weight at each rebalance, banking
// gains instead of letting one asset run away with the book. All arithmetic
// is integer basis points; no clock, no environment, no randomness, so two
// runs produce byte-identical action logs.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState } from "./vendor/makefun-bars.ts";
import type { Batch } from "./vendor/makefun-bars.ts";
import type { OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOLS = ["NVDAX", "QQQX", "SPYX", "TSLAX"] as const;
const BPS = 10_000n;
// Target weight per held asset, in bps of equity (cap is 50%).
const TARGET_WEIGHT_BPS = 4_500n;
// Enter when an asset's momentum score beats this (bps); exit below this.
const ENTER_SCORE_BPS = 25n;
const EXIT_SCORE_BPS = 0n;
// Cut a position whose mark has fallen this far below its cost (bps).
const STOP_LOSS_BPS = -100n;
// Score and rebalance once an hour (one batch = one minute bar).
const REBALANCE_EVERY = 60;
// Slippage guard on every order, measured from the latest close (bps).
const MAX_SLIPPAGE_BPS = 300;
// Minimum notional of a buy, in micro-USDC ($1 = 1_000_000).
const MIN_NOTIONAL = 1_000_000n;
// Trim a held position back to target when it exceeds it by this much
// (micro-USDC); rebalancing to target banks gains and keeps the bot trading.
const TRIM_MIN = 2_000_000n;
// Fresh entries scale in over three bars: a third at once, then a third
// on each of the next two bars while momentum still holds.
const SCALE_IN_TRANCHES = 3n;

// Trailing closes per symbol, oldest first. Appended from each batch's bars.
const closes = new Map<string, bigint[]>();
// Remaining tranches of a fresh entry: symbol -> {rest, left}.
const staged = new Map<string, { rest: bigint; left: bigint }>();

function pushCloses(batch: Batch): void {
  for (const bar of batch.bars) {
    let hist = closes.get(bar.symbol);
    if (hist === undefined) {
      hist = [];
      closes.set(bar.symbol, hist);
    }
    hist.push(BigInt(bar.c));
  }
}

// Trailing return over `n` bars, in bps, or null without enough history.
function trailingReturn(symbol: string, n: number): bigint | null {
  const hist = closes.get(symbol);
  if (hist === undefined || hist.length <= n) return null;
  const now = hist[hist.length - 1]!;
  const then = hist[hist.length - 1 - n]!;
  if (then === 0n) return null;
  return ((now - then) * BPS) / then;
}

// Momentum score: 60-minute return plus half the 240-minute return.
function score(symbol: string): bigint | null {
  const r60 = trailingReturn(symbol, 60);
  if (r60 === null) return null;
  const r240 = trailingReturn(symbol, 240);
  return r240 === null ? r60 : r60 + r240 / 2n;
}

// Unrealised return of a held position vs its cost, in bps.
function unrealisedBps(state: BarsState, symbol: string): bigint | null {
  const pos = state.positions.get(symbol);
  if (pos === undefined) return null;
  const mark = state.value(symbol, pos.qty);
  if (pos.cost === 0n) return null;
  return ((mark - pos.cost) * BPS) / pos.cost;
}

async function onBatch(state: BarsState, batch: Batch): Promise<OrderInput[]> {
  pushCloses(batch);
  if (state.warmingUp) return [];
  const orders: OrderInput[] = [];
  const sold = new Set<string>();

  // Cash on hand bounds every buy of this reply: sells of this reply do
  // not fund buys, so track what the queued buys have already committed.
  let cashLeft = state.cash;

  // 1. Stop-loss first, every bar: cut any position down 100 bps vs cost.
  for (const symbol of SYMBOLS) {
    const pos = state.positions.get(symbol);
    if (pos === undefined || pos.qty === 0n) continue;
    const u = unrealisedBps(state, symbol);
    if (u !== null && u <= STOP_LOSS_BPS) {
      orders.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      sold.add(symbol);
      staged.delete(symbol);
    }
  }

  // 2. Later tranches of a fresh entry, one per bar, while momentum holds.
  for (const [symbol, st] of Array.from(staged.entries())) {
    staged.delete(symbol);
    if (sold.has(symbol)) continue;
    const pos = state.positions.get(symbol);
    if (pos === undefined || pos.qty === 0n) continue;
    const s = score(symbol);
    if (s === null || s <= ENTER_SCORE_BPS) continue;
    let notional = st.rest / st.left;
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    if (notional > cashLeft) notional = cashLeft;
    if (notional <= MIN_NOTIONAL) continue;
    orders.push({ side: "buy", symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= notional;
    const rest = st.rest - notional;
    const left = st.left - 1n;
    if (left > 0n && rest > MIN_NOTIONAL) staged.set(symbol, { rest, left });
  }

  // 3. Hourly decisions, per asset: enter on strong momentum, exit on none.
  if (batch.seq % REBALANCE_EVERY === 0) {
    for (const symbol of SYMBOLS) {
      const s = score(symbol);
      if (s === null) continue;
      const pos = state.positions.get(symbol);
      const held = pos !== undefined && pos.qty > 0n;
      if (held && s < EXIT_SCORE_BPS && !sold.has(symbol)) {
        orders.push({ side: "sell", symbol, qty: pos!.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sold.add(symbol);
        staged.delete(symbol);
        continue;
      }
      if (s <= ENTER_SCORE_BPS) continue;
      const heldValue = held ? state.value(symbol, pos!.qty) : 0n;
      const targetValue = (TARGET_WEIGHT_BPS * state.equity) / BPS;
      if (held && heldValue - targetValue > TRIM_MIN && !sold.has(symbol)) {
        // Sell the excess back to target weight.
        const sym = state.symbols.get(symbol)!;
        const price = state.close(symbol)!;
        const excess = heldValue - targetValue;
        const qty = (excess * 10n ** BigInt(sym.qty_scale + sym.price_scale)) / (price * 10n ** BigInt(state.hello.capital.quote_scale));
        if (qty > 0n && qty < pos!.qty) {
          orders.push({ side: "sell", symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          continue;
        }
      }
      let notional = targetValue - heldValue;
      if (notional <= MIN_NOTIONAL) continue;
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      if (notional <= MIN_NOTIONAL) continue;
      if (!held) {
        // Fresh entry: first third now, the rest staged over two more bars.
        const first = notional / SCALE_IN_TRANCHES;
        const rest = notional - first;
        orders.push({ side: "buy", symbol, notional_quote_units: first, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= first;
        if (rest > MIN_NOTIONAL) staged.set(symbol, { rest, left: SCALE_IN_TRANCHES - 1n });
      } else {
        orders.push({ side: "buy", symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= notional;
      }
    }
  }

  return orders;
}

await runBars({ onBatch });
