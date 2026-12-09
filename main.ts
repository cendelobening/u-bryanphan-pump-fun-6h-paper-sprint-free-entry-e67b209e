// Early-burst rider: a deterministic paper-trading bot for the Pump.fun 6H replay.
//
// Design (my own, from studying the dev dataset):
//   - The first trades of a fresh coin carry the whole early move: buying at
//     the first trade's price and selling five trades later averages +30% on
//     the dev data, and the average coin keeps climbing for its first ~15
//     trades. But the burst happens inside one or two slots, and an order
//     decided now only fills two slots later, so by the time a fill lands the
//     burst is already priced in. Chasing a coin after real buy flow has
//     shown up means buying the top: that version lost money on every exit
//     shape I tried (momentum, dip, retest, whale-follow, survivor).
//   - So this bot does the opposite of chasing: it enters on a coin's FIRST
//     trade or two, at the lowest attainable base, with a small size (at most
//     1% of the coin's real SOL reserves, capped at 0.25 SOL), and it gets
//     out fast -- take profit +30%, disaster stop -30%, or after five more
//     trades, whichever comes first. Losers are cut by the trade-count exit
//     before they can bleed, winners are banked before the burst fades.
//   - A tight 1% buy slippage is the second filter: a buy whose fill would
//     land more than 1% above the decision price is rejected for free, so the
//     bot never pays burst prices for a coin it decided to buy calm.
//   - At most 5 open positions, so a bad coin can never sink the run.
//   - Everything is decided from the hello handshake state and each batch of
//     orders; the bot never reads the clock, the environment or Math.random,
//     so two runs produce byte-identical action logs.
//
// The hello message arrives first and carries the seed, capital and caps; each
// batch after that carries one slot of events plus the fills and account, and
// this bot answers each batch with the orders decided on that slot.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- tuning constants (lamports / bps / trades) -----------------------------
const ENTRY_MIN_TRADES = 1; // enter on a coin's first trade
const ENTRY_MAX_TRADES = 2; // ...or its second; later is already the top
const BUY_SIZE_CAP = 250_000_000n; // 0.25 SOL max per coin
const MIN_BUY = 10_000_000n; // 0.01 SOL: guardrail round-trip floor
const TAKE_PROFIT_BPS = 3000n; // +30%
const STOP_LOSS_BPS = 3000n; // -30% disaster stop only
const MAX_HOLD_TRADES = 5; // exit after five more trades on the coin
const BUY_SLIPPAGE_BPS = 100; // 1%: refuse to pay burst prices
const SELL_SLIPPAGE_BPS = 1000;

// ---- per-mint early stats ----------------------------------------------------
interface MintStats {
  trades: number;
  entered: boolean; // a buy was already sent for this mint
}

interface EntryRef {
  num: bigint; // virtual_quote_reserves at decision time (price numerator)
  den: bigint; // virtual_token_reserves at decision time (price denominator)
  trades: number; // trades seen on the mint when the buy was decided
  slot: number;
}

const stats = new Map<string, MintStats>();
const entryRefs = new Map<string, EntryRef>();
// Mints with a sell already sent and not yet resolved: do not send another.
const pendingSells = new Set<string>();
// client_id -> mint for buys sent, so a rejected buy can be retried.
const pendingBuys = new Map<string, string>();

// Compare two prices (num/den rationals) with a threshold in bps:
// returns true when cur >= ref * (10000 + bps) / 10000.
function priceUpBy(refNum: bigint, refDen: bigint, curNum: bigint, curDen: bigint, bps: bigint): boolean {
  return curNum * refDen * 10000n >= refNum * curDen * (10000n + bps);
}

// Returns true when cur <= ref * (10000 - bps) / 10000.
function priceDownBy(refNum: bigint, refDen: bigint, curNum: bigint, curDen: bigint, bps: bigint): boolean {
  return curNum * refDen * 10000n <= refNum * curDen * (10000n - bps);
}

function curvePrice(state: BotState, mint: string): { num: bigint; den: bigint } | null {
  const c = state.curves.get(mint);
  if (c === undefined || c.complete) return null;
  if (c.virtual_token_reserves <= 0n || c.virtual_quote_reserves <= 0n) return null;
  return { num: c.virtual_quote_reserves, den: c.virtual_token_reserves };
}

await runBot({
  onBatch(state: BotState, batch: Batch) {
    const orders: OrderInput[] = [];

    // 0. Resolve pending orders from this batch's fills: a rejected buy may
    // be retried while its entry window is still open; a resolved sell frees
    // the mint for a fresh exit decision.
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        const mint = pendingBuys.get(f.client_id);
        if (mint !== undefined) {
          pendingBuys.delete(f.client_id);
          if (f.status !== 'filled') {
            const s = stats.get(mint);
            if (s !== undefined) s.entered = false;
            entryRefs.delete(mint);
          }
        }
      } else if (f.side === 'sell') {
        pendingSells.delete(f.mint);
        if (f.status === 'filled') entryRefs.delete(f.mint);
      }
    }

    // 1. Fold this batch's events into the per-mint early stats.
    for (const e of batch.events) {
      if (e.event === 'CompleteEvent') {
        entryRefs.delete(e.mint);
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let s = stats.get(e.mint);
      if (s === undefined) {
        s = { trades: 0, entered: false };
        stats.set(e.mint, s);
      }
      s.trades += 1;
    }

    // 2. Exits: check every open position against its entry reference price.
    // A position leaves on take-profit, on the disaster stop, or once the
    // coin has printed five more trades since the buy was decided.
    for (const [mint, holding] of state.positions) {
      const ref = entryRefs.get(mint);
      const price = curvePrice(state, mint);
      if (ref === undefined || price === null) continue;
      const s = stats.get(mint);
      const tradesSinceEntry = s === undefined ? 0 : s.trades - ref.trades;
      let exit = false;
      if (priceUpBy(ref.num, ref.den, price.num, price.den, TAKE_PROFIT_BPS)) exit = true;
      else if (priceDownBy(ref.num, ref.den, price.num, price.den, STOP_LOSS_BPS)) exit = true;
      else if (tradesSinceEntry >= MAX_HOLD_TRADES) exit = true;
      if (exit && !pendingSells.has(mint)) {
        pendingSells.add(mint);
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // 3. Entries: a coin's first or second trade is the cheapest base this
    // bot can ever get, so enter then or never. A slot opens only when fewer
    // than 5 positions are committed (held plus buys already sent), and cash
    // must cover the buy plus its tx fee. The size is the most the reply may
    // spend on the mint (1% of its real SOL reserves), capped at 0.25 SOL.
    if (state.committedPositionCount() < state.hello.caps.max_open_positions) {
      const seen = new Set<string>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        if (seen.has(e.mint)) continue;
        seen.add(e.mint);
        const s = stats.get(e.mint);
        if (s === undefined || s.entered) continue;
        if (s.trades < ENTRY_MIN_TRADES || s.trades > ENTRY_MAX_TRADES) continue;
        if (state.positions.has(e.mint)) continue;
        const cap = state.maxBuyLamports(e.mint);
        let size = cap < BUY_SIZE_CAP ? cap : BUY_SIZE_CAP;
        if (size < MIN_BUY) continue;
        const free = state.freeCashLamports();
        if (free < size + state.txFeeLamports()) {
          // Shrink to what free cash allows, still respecting the floor.
          size = free - state.txFeeLamports();
          if (size < MIN_BUY) continue;
        }
        const price = curvePrice(state, e.mint);
        if (price === null) continue;
        s.entered = true;
        entryRefs.set(e.mint, {
          num: price.num,
          den: price.den,
          trades: s.trades,
          slot: batch.slot,
        });
        const clientId = state.clientId();
        pendingBuys.set(clientId, e.mint);
        orders.push({
          side: 'buy',
          client_id: clientId,
          mint: e.mint,
          quote_lamports: size,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        if (
          state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >=
          state.hello.caps.max_open_positions
        ) {
          break;
        }
      }
    }

    return orders;
  },
});
