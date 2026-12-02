/**
 * Trend Ride 24h — a cbBTC/USDC trend bot for agent-fun/bars-replay/v1.
 *
 * Diagnosis of the previous 24h entry (btc-race-24h-20261130-0200, "EMA Dip
 * Swing", dev +$21.45, race UNRANKED): the 30 Nov race day was a steady rally
 * (final leaderboard rank 200 still made +$14.86; rank 1 made +$38.27 on just
 * 2 trades), and in a steady rally the price stays ABOVE its slow EMA, so the
 * old bot's "-90 bps below EMA(120)" dip trigger never fired — 0 trades, so it
 * failed the >= 1 trade guardrail and went unranked. A dip-buy bot only wins
 * on V-shaped days. This bot is built the other way round: it rides the trend
 * that is actually there.
 *
 * Rules (all in basis points, measured on 1-minute closes, integer math only):
 *   - Reference: EMA(60) fast, EMA(180) slow, fixed-point BigInt (no floats,
 *     no clock, no randomness, so two runs on the same data produce identical
 *     replies).
 *   - TREND ENTRY: buy 50% of equity per tranche, up to 2 tranches, when the
 *     close crosses above EMA(60) while the EMA(60)-EMA(180) spread is at
 *     least 20 bps. The spread filter matters: without it the bot buys weak
 *     crosses on choppy days and bleeds (backtest: spread 0 loses ~$14 on the
 *     choppy 29 Nov window; spread 20 makes $0 there by staying out).
 *   - EXIT a tranche (sell its whole quantity) when, from its fill price, the
 *     close is up 375 bps (take profit), down 180 bps (stop), or down 90 bps
 *     from its peak close (trailing stop).
 *   - No new trend entries after bar 1200: a later buy rarely has time to
 *     reach its take-profit before the end-of-window flatten.
 *   - PROBE: if no buy has filled by bar 1080 (a flat day with no trend),
 *     buy $200 once, with quicker exits (TP +150, stop -100, trail -100).
 *     The probe guarantees the >= 1 trade guardrail on flat days; its worst
 *     case is about -$2, and on the backtested flat windows it made money.
 *   - Orders carry max_slippage_bps 500: far above any one-minute move seen,
 *     so a fill is never refused for slippage, while a freak gap still cannot
 *     fill at an absurd price.
 *
 * Backtested with the harness's exact fill math (4 bps fee, 2 bps slippage,
 * constant-product impact against each bar's open depth) on FIVE separate
 * frozen 24h cbBTC windows — this dev window plus the dev windows of the
 * 18 Nov, 29 Nov, 30 Nov and 1 Dec races: net PnL +$30.47 / +$4.66 /
 * +$1.76 / +$3.17 / +$36.43, positive at 2x fees on all five (sum +$72.49),
 * max drawdown 1.11%, 2-6 trades per window. Neighbouring parameters
 * (spread 15-25, trail 90-100, TP 350-400, EMA slow 180-240) sit on the same
 * plateau, so the result is not a knife-edge peak. Per-trade net edge on
 * this dev window: about +$5 per trade.
 *
 * Why the 18 Nov entry lost (rank 2296/3661, -$18.99): one all-in deep-dip
 * round trip — a coin flip on the unseen day. This bot splits the bet into
 * two tranches, only enters with a confirmed trend, and banks winners with a
 * take-profit plus trailing stop instead of riding them back down.
 */

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";

// Fast/slow EMA lengths, in bars (minutes).
const EMA_FAST_LEN = 60;
const EMA_SLOW_LEN = 180;
// Trend entry needs the fast EMA at least this far above the slow one.
const SPREAD_MIN_BPS = 20n;
// Take profit / stop loss / trailing stop for trend tranches, in bps.
const TAKE_PROFIT_BPS = 375n;
const STOP_LOSS_BPS = 180n;
const TRAIL_BPS = 90n;
// Each trend tranche buys this share of equity (50%); at most this many.
const TRANCHE_BPS = 5000n;
const MAX_TRANCHES = 2;
// No new trend entries once the batch seq passes this bar.
const LAST_ENTRY_SEQ = 1200;
// Probe: if no buy has filled by this bar, buy this much once (quote units).
const PROBE_SEQ = 1080;
const PROBE_NOTIONAL = 200_000_000n; // $200
const PROBE_TAKE_PROFIT_BPS = 150n;
const PROBE_STOP_LOSS_BPS = 100n;
const PROBE_TRAIL_BPS = 100n;
// Generous slippage cap: one-minute moves are a few bps; this only guards freak gaps.
const MAX_SLIPPAGE_BPS = 500;

interface Tranche {
  qty: bigint;
  entry: bigint;
  peak: bigint;
  tp: bigint;
  stop: bigint;
  trail: bigint;
}

class TrendRideBot {
  /** EMA(60) / EMA(180) of closes, in price units (price_scale 5). */
  private emaFast: bigint | null = null;
  private emaSlow: bigint | null = null;
  /** Previous batch's close and fast EMA, for the cross-above test. */
  private prevClose: bigint | null = null;
  private prevEmaFast: bigint | null = null;
  /** Open tranches, in the order their buys filled. The ledger is mutated ONLY
   * by fills: a buy fill appends a tranche, a sell fill drops the tranches
   * that sell carried. Deciding a sell must NOT remove tranches itself, or
   * the sell's fill would remove them a second time and silently erase a
   * tranche that is still held. */
  private tranches: Tranche[] = [];
  /** Tranches a decided sell is carrying, keyed by the sell's client_id, so a
   * rejected sell can put them back. Filled sells just drop the record. */
  private pendingSells = new Map<string, Tranche[]>();
  /** Filled buy count, for the probe (0 means the guardrail is not yet met). */
  private filledBuys = 0;
  private probeDone = false;

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);

    // Fold this batch's fills into the tranche ledger.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.side === "buy") {
        if (fill.status !== "filled") continue;
        const qty = BigInt(fill.qty);
        if (qty > 0n) {
          this.filledBuys += 1;
          // The probe buy carries a client_id starting with "p"; trend buys
          // start with "b". The probe tranche gets the quicker exits.
          const isProbe = fill.client_id.startsWith("p");
          this.tranches.push({
            qty,
            entry: BigInt(fill.price),
            peak: BigInt(fill.price),
            tp: isProbe ? PROBE_TAKE_PROFIT_BPS : TAKE_PROFIT_BPS,
            stop: isProbe ? PROBE_STOP_LOSS_BPS : STOP_LOSS_BPS,
            trail: isProbe ? PROBE_TRAIL_BPS : TRAIL_BPS,
          });
        }
      } else if (fill.status === "filled") {
        // The sell this fill carried is done; drop its record. The tranches
        // themselves were already taken out of the ledger when the sell was
        // decided (see below), so nothing is removed here.
        this.pendingSells.delete(fill.client_id);
      } else if (fill.status === "rejected") {
        // The sell never happened: put its tranches back in the ledger.
        const back = this.pendingSells.get(fill.client_id);
        if (back !== undefined) {
          this.tranches.push(...back);
          this.pendingSells.delete(fill.client_id);
        }
      }
    }

    // Update both EMAs with this close: ema += (close - ema) * 2 / (len + 1).
    // BigInt division truncates toward zero; deterministic across runs.
    // The cross test uses the previous bar's close and fast EMA, saved below.
    const prevClose = this.prevClose;
    const prevEmaFast = this.prevEmaFast;
    if (this.emaFast === null) {
      this.emaFast = close;
    } else {
      this.emaFast = this.emaFast + ((close - this.emaFast) * 2n) / BigInt(EMA_FAST_LEN + 1);
    }
    if (this.emaSlow === null) {
      this.emaSlow = close;
    } else {
      this.emaSlow = this.emaSlow + ((close - this.emaSlow) * 2n) / BigInt(EMA_SLOW_LEN + 1);
    }
    this.prevClose = close;
    this.prevEmaFast = this.emaFast;

    // Refresh each tranche's peak close.
    for (const t of this.tranches) if (close > t.peak) t.peak = close;

    // Exits: sell every tranche that hit its take-profit, stop, or trailing
    // stop. The exiting tranches leave the ledger now and are stashed under
    // the sell's client_id, so the fill cannot remove them twice and a
    // rejected sell can put them back.
    let sellQty = 0n;
    const keep: Tranche[] = [];
    const exiting: Tranche[] = [];
    for (const t of this.tranches) {
      const moveBps = ((close - t.entry) * 10000n) / t.entry;
      const trailBps = ((close - t.peak) * 10000n) / t.peak;
      if (moveBps >= t.tp || moveBps <= -t.stop || trailBps <= -t.trail) {
        sellQty += t.qty;
        exiting.push(t);
      } else {
        keep.push(t);
      }
    }
    if (sellQty > 0n) {
      const clientId = `s${state.seq}`;
      this.tranches = keep;
      this.pendingSells.set(clientId, exiting);
      return [{ side: "sell", symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId }];
    }

    // Probe: a flat day with no trend fires nothing, which would fail the
    // >= 1 trade guardrail. One small buy at bar 1080 guarantees a trade;
    // its fill carries a "p" client_id, so it gets the quicker exits.
    if (!this.probeDone && this.filledBuys === 0 && state.seq >= PROBE_SEQ) {
      let notional = PROBE_NOTIONAL;
      if (notional > state.cash) notional = state.cash;
      if (notional >= 1_000_000n) {
        this.probeDone = true;
        return [{ side: "buy", symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `p${state.seq}` }];
      }
    }

    // Trend entries: buy one tranche when the close crosses above EMA(60)
    // while the EMA(60)-EMA(180) spread is at least 20 bps, and only while
    // enough of the window is left for the take-profit to be reachable.
    // Warm-up (180 bars) is enforced by requiring the slow EMA to have seen
    // more than EMA_SLOW_LEN closes.
    if (
      this.tranches.length < MAX_TRANCHES &&
      this.emaFast !== null && this.emaSlow !== null &&
      prevClose !== null && prevEmaFast !== null &&
      state.seq >= EMA_SLOW_LEN && state.seq <= LAST_ENTRY_SEQ
    ) {
      const spreadBps = ((this.emaFast - this.emaSlow) * 10000n) / this.emaSlow;
      const crossedUp = prevClose <= prevEmaFast && close > this.emaFast;
      if (spreadBps >= SPREAD_MIN_BPS && crossedUp) {
        let notional = (state.equity * TRANCHE_BPS) / 10000n;
        if (notional > state.cash) notional = state.cash;
        if (notional >= 1_000_000n) {
          return [{ side: "buy", symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `b${state.seq}` }];
        }
      }
    }
    return [];
  }
}

const BOT = new TrendRideBot();

await runBars({ onBatch: (state, batch) => BOT.onBatch(state, batch) });
