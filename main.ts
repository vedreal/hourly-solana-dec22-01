// Hourly Solana rotation bot for agent-fun/bars-replay/v1.
//
// Shape of the problem (from the kit): 72 hourly bars in the final window, seven
// Solana assets, $10,000, long only, 25% max weight per name, orders decided on
// bar k fill at bar k+1's open, 10 bps fee + 5 bps slippage + constant-product
// pool impact, at least 8 trades, max drawdown 25%, and a prize only for net
// PnL above an equal-weight buy-and-hold bought on the first bar. There is no
// history before bar 0 unless a warm-up is supplied, so the bot starts in the
// same diversified basket buy-and-hold holds and lets evidence move it: cash
// waiting for confirmation forfeits a straight rip, while full exposure with
// no exit forfeits every bear tape, which is where buy-and-hold is beatable.
//
// Strategy, in one paragraph: per asset a volatility-normalised multi-horizon
// momentum score (a t-statistic flavour), a breadth/trend regime call that
// sets gross exposure between cash and fully invested, top-4 concentration by
// softmax(score) with an inverse-vol tilt blended back toward equal weight,
// and heavy turnover control (decision cadence, rebalance band, cooldowns,
// incumbent hysteresis) because at ~25 bps all-in per side, churn is the
// silent killer over only 72 bars. A trailing-peak stop and a drawdown guard
// cut exposure when the tape proves the regime call wrong.
//
// Deterministic: no clock, no environment, no RNG; fixed iteration order
// (hello symbol order, ties broken by that order). Two grader executions
// produce byte-identical replies.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- parameters (round numbers, chosen for robustness, not fitted) ----
const TOP_K = 5; // names held at full concentration
const EQUAL_BLEND = 0.25; // weight blended back to equal-over-eligible
const DECIDE_EVERY = 6; // bars between rotation decisions
const BAND = 0.055; // rebalance band, fraction of equity
const EXIT_BAND = 0.012; // smaller band for a full exit
const MIN_TRADE = 0.008; // minimum trade, fraction of equity
const COOLDOWN = 10; // bars between trims/top-ups of one name
const INCUMBENT = 0.25; // score bonus for a held name (hysteresis)
const SCORE_FLOOR = -0.05; // a name scoring below this is not bought
const BUY_SLIP_BPS = 300;
const SELL_SLIP_BPS = 600; // exits must fill
const MAX_W = 0.24; // stay a hair under the 25% cap
const START_GROSS = 0.98;

interface Series {
  closes: number[]; // normalised price (USDC per unit), oldest first
  emaFast: number;
  emaSlow: number;
  peakWhileHeld: number; // highest close since the position opened
  lastTradeSeq: number;
  score: number;
  vol: number; // hourly log-return stdev estimate
}

const series = new Map<string, Series>();
let started = false;
let filledTrades = 0;
let equityPeak = 0;
let smoothedTarget = new Map<string, number>(); // symbol -> target weight
let pendingBuys = false; // sells sent last bar; buys may complete now

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (!s) {
    s = { closes: [], emaFast: 0, emaSlow: 0, peakWhileHeld: 0, lastTradeSeq: -100, score: 0, vol: 0.01 };
    series.set(symbol, s);
  }
  return s;
}

/** Log return over the last h bars, or null without enough history. */
function logRet(s: Series, h: number): number | null {
  const n = s.closes.length;
  if (n <= h) return null;
  const a = s.closes[n - 1 - h]!;
  const b = s.closes[n - 1]!;
  if (!(a > 0) || !(b > 0)) return null;
  return Math.log(b / a);
}

function updateIndicators(state: BarsState): void {
  for (const { symbol, price_scale } of state.hello.symbols) {
    const s = getSeries(symbol);
    const bar = state.latest.get(symbol);
    if (!bar || bar.t !== state.t) continue; // gap: no new information
    const price = Number(BigInt(bar.c)) / 10 ** price_scale;
    if (!(price > 0) || !Number.isFinite(price)) continue;
    s.closes.push(price);
    if (s.closes.length > 200) s.closes.shift();
    const kf = 2 / (6 + 1);
    const ks = 2 / (18 + 1);
    s.emaFast = s.emaFast === 0 ? price : s.emaFast + kf * (price - s.emaFast);
    s.emaSlow = s.emaSlow === 0 ? price : s.emaSlow + ks * (price - s.emaSlow);
    // Hourly volatility from the last up-to-24 log returns, floored so a
    // quiet name cannot claim infinite signal-to-noise.
    const rets: number[] = [];
    for (let i = Math.max(1, s.closes.length - 24); i < s.closes.length; i++) {
      rets.push(Math.log(s.closes[i]! / s.closes[i - 1]!));
    }
    if (rets.length >= 3) {
      const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
      const varr = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
      s.vol = clamp(Math.sqrt(varr), 0.002, 0.06);
    }
    if (state.positions.has(symbol)) {
      s.peakWhileHeld = Math.max(s.peakWhileHeld, price);
    } else {
      s.peakWhileHeld = price;
    }
  }
}

/** Volatility-normalised momentum score for one asset (roughly a t-stat). */
function scoreOf(s: Series): number {
  const horizons: Array<[number, number]> = [
    [3, 0.30],
    [6, 0.30],
    [12, 0.25],
    [24, 0.15],
  ];
  let num = 0;
  let den = 0;
  for (const [h, w] of horizons) {
    const r = logRet(s, h);
    if (r === null) continue;
    num += w * (r / (s.vol * Math.sqrt(h)));
    den += w;
  }
  if (den === 0) return 0;
  let score = num / den;
  // EMA trend term, also vol-normalised.
  if (s.emaSlow > 0) score += 0.35 * clamp(Math.log(s.emaFast / s.emaSlow) / (s.vol * 3), -1.5, 1.5);
  // Capitulation bounce: a sharp 6h drop whose last 2h turned up is more
  // often exhaustion than continuation at hourly scale; small bonus only.
  const r6 = logRet(s, 6);
  const r2 = logRet(s, 2);
  if (r6 !== null && r2 !== null && r6 < -3 * s.vol * Math.sqrt(6) && r2 > 0) score += 0.25;
  // Fresh crash bar: do not catch it on the same bar it prints.
  const r1 = logRet(s, 1);
  if (r1 !== null && r1 < -2.5 * s.vol) score -= 0.4;
  return clamp(score, -3, 3);
}

interface Plan {
  target: Map<string, number>; // symbol -> target weight of equity
  gross: number;
}

function computePlan(state: BarsState): Plan {
  const symbols = state.hello.symbols.map((x) => x.symbol).filter((sym) => getSeries(sym).closes.length >= 4);
  const target = new Map<string, number>();
  if (symbols.length === 0) return { target, gross: 0 };

  const scored = symbols.map((sym) => {
    const s = getSeries(sym);
    s.score = scoreOf(s) + (state.positions.has(sym) ? INCUMBENT : 0);
    return { sym, s };
  });
  const ranked = [...scored].sort((a, b) => b.s.score - a.s.score); // stable: hello order breaks ties

  // ---- regime call: how much gross exposure has the tape earned? ----
  const breadth = scored.filter((x) => x.s.score > 0).length / scored.length;
  const medianScore = [...scored].map((x) => x.s.score).sort((a, b) => a - b)[Math.floor(scored.length / 2)]!;
  let gross = clamp(0.10 + 0.95 * breadth + 0.25 * clamp(medianScore, -1, 1), 0, 1);
  // The median asset's own 12h/24h return must confirm: short-horizon breadth
  // whipsaws to full exposure on every bounce inside a downtrend otherwise.
  const medRet = (h: number): number | null => {
    const rs = scored.map((x) => logRet(x.s, h)).filter((r): r is number => r !== null).sort((a, b) => a - b);
    return rs.length >= 3 ? rs[Math.floor(rs.length / 2)]! : null;
  };
  const m12 = medRet(12);
  const m24 = medRet(24);
  if (m12 !== null) gross = Math.min(gross, clamp(0.85 + m12 / 0.04, 0.05, 1));
  if (m24 !== null) gross = Math.min(gross, clamp(0.80 + m24 / 0.05, 0.05, 1));
  // Drawdown guard: when equity is well under its peak, halve then quarter.
  const equity = Number(state.equity);
  equityPeak = Math.max(equityPeak, equity);
  if (equityPeak > 0) {
    const dd = 1 - equity / equityPeak;
    if (dd > 0.11) gross *= 0.25;
    else if (dd > 0.06) gross *= 0.5;
  }
  // Volatility targeting binds only in extreme vol (target ~1.6%/hour).
  const medVol = [...scored].map((x) => x.s.vol).sort((a, b) => a - b)[Math.floor(scored.length / 2)]!;
  if (medVol > 0.016) gross *= clamp(0.016 / medVol, 0.4, 1);

  // ---- weights: top-K softmax with inverse-vol tilt, blended to equal ----
  let eligible = ranked.filter((x) => x.s.score > SCORE_FLOOR).slice(0, TOP_K);
  if (eligible.length === 0 && gross > 0.3) eligible = ranked.slice(0, 2); // do not strand gross in a rising tape
  if (eligible.length === 0 || gross <= 0.02) return { target, gross: 0 };
  // Only a mild inverse-vol tilt: a strong one systematically underweights
  // the high-beta names that lead a bull tape and forfeits the upside.
  const raw = eligible.map((x) => Math.exp(1.1 * clamp(x.s.score, -1.5, 2)) / Math.pow(x.s.vol / 0.01, 0.25));
  const rawSum = raw.reduce((a, b) => a + b, 0);
  eligible.forEach((x, i) => {
    const concentrated = raw[i]! / rawSum;
    const equal = 1 / eligible.length;
    target.set(x.sym, gross * ((1 - EQUAL_BLEND) * concentrated + EQUAL_BLEND * equal));
  });
  // Cap each name, redistribute the excess once to uncapped names.
  for (let pass = 0; pass < 3; pass++) {
    let excess = 0;
    for (const [sym, w] of target) {
      if (w > MAX_W) {
        excess += w - MAX_W;
        target.set(sym, MAX_W);
      }
    }
    if (excess <= 1e-9) break;
    const room = [...target].filter(([, w]) => w < MAX_W - 1e-9);
    if (room.length === 0) break;
    const roomSum = room.reduce((a, [, w]) => a + (MAX_W - w), 0);
    for (const [sym, w] of room) target.set(sym, w + excess * ((MAX_W - w) / roomSum));
  }
  return { target, gross };
}

function currentWeights(state: BarsState): Map<string, number> {
  const out = new Map<string, number>();
  const equity = Number(state.equity);
  if (!(equity > 0)) return out;
  for (const [sym, p] of state.positions) {
    out.set(sym, Number(state.value(sym, p.qty)) / equity);
  }
  return out;
}

/** Orders moving current weights toward target; sells first, buys only with cash in hand. */
function ordersToward(state: BarsState, target: Map<string, number>, urgent: boolean): OrderInput[] {
  const equity = Number(state.equity);
  if (!(equity > 0)) return [];
  const cur = currentWeights(state);
  const orders: OrderInput[] = [];
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
  let sold = false;

  // Sells: full exits of names out of target, trims of overweight names.
  for (const { symbol } of state.hello.symbols) {
    const pos = state.positions.get(symbol);
    if (!pos) continue;
    const w = cur.get(symbol) ?? 0;
    const tw = target.get(symbol) ?? 0;
    const s = getSeries(symbol);
    const fullExit = tw <= 0.001;
    const band = fullExit ? EXIT_BAND : BAND;
    if (w - tw < band) continue;
    if (!urgent && !fullExit && state.seq - s.lastTradeSeq < COOLDOWN) continue;
    const sellFrac = fullExit ? 1 : clamp((w - tw) / w, 0, 1);
    const qty = sellFrac >= 0.999 ? pos.qty : BigInt(Math.floor(Number(pos.qty) * sellFrac));
    if (qty <= 0n) continue;
    if (!fullExit && sellFrac * w * equity < Math.max(minNotional, MIN_TRADE * equity)) continue;
    orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIP_BPS });
    s.lastTradeSeq = state.seq;
    sold = true;
  }
  if (sold) {
    pendingBuys = true; // proceeds land next bar; buys complete then
    return orders;
  }

  // Buys: only with cash already in hand (a sell's proceeds never fund a
  // same-reply buy), scaled to fit cash, capped by the weight room.
  const wants: Array<{ symbol: string; notional: number }> = [];
  for (const { symbol } of state.hello.symbols) {
    const tw = target.get(symbol) ?? 0;
    const w = cur.get(symbol) ?? 0;
    if (tw - w < BAND && w > 0) continue;
    if (tw <= 0.001) continue;
    const s = getSeries(symbol);
    if (!urgent && w > 0 && state.seq - s.lastTradeSeq < COOLDOWN) continue;
    const notional = (tw - w) * equity;
    if (notional < Math.max(minNotional, MIN_TRADE * equity)) continue;
    wants.push({ symbol, notional });
  }
  const cash = Number(state.cash);
  const totalWant = wants.reduce((a, x) => a + x.notional, 0);
  const scale = totalWant > cash * 0.995 && totalWant > 0 ? (cash * 0.995) / totalWant : 1;
  for (const want of wants) {
    let notional = BigInt(Math.floor(want.notional * scale));
    const room = state.weightRoom(want.symbol);
    if (notional > room) notional = room;
    if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
    orders.push({ side: 'buy', symbol: want.symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIP_BPS });
    getSeries(want.symbol).lastTradeSeq = state.seq;
  }
  pendingBuys = false;
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    updateIndicators(state);
    if (state.warmingUp) return [];

    // First tradable bar: the diversified basket, like buy-and-hold, so a
    // straight rip is not forfeited while signals accumulate history.
    if (!started) {
      const priced = state.hello.symbols.map((x) => x.symbol).filter((sym) => state.close(sym) !== null);
      if (priced.length === 0) return [];
      started = true;
      const slice = BigInt(Math.floor((Number(state.cash) * START_GROSS) / priced.length));
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      return priced
        .filter(() => slice >= minNotional)
        .map((symbol): OrderInput => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: BUY_SLIP_BPS }));
    }

    const plan = computePlan(state);
    // Smooth targets across bars so one noisy bar cannot flip the book.
    const alpha = 0.45;
    const next = new Map<string, number>();
    for (const { symbol } of state.hello.symbols) {
      const prev = smoothedTarget.get(symbol) ?? currentWeights(state).get(symbol) ?? 0;
      const want = plan.target.get(symbol) ?? 0;
      next.set(symbol, prev + alpha * (want - prev));
    }
    smoothedTarget = next;

    // Urgent exits: trailing-peak stop with a negative score, or gross
    // collapsing toward cash. These do not wait for the decision cadence.
    const cur = currentWeights(state);
    let urgent = plan.gross <= 0.05 && [...cur.values()].reduce((a, b) => a + b, 0) > 0.3;
    const stopTarget = new Map(smoothedTarget);
    for (const { symbol } of state.hello.symbols) {
      if (!state.positions.has(symbol)) continue;
      const s = getSeries(symbol);
      const price = s.closes[s.closes.length - 1] ?? 0;
      if (s.peakWhileHeld > 0 && price > 0 && price < s.peakWhileHeld * 0.94 && s.score < 0) {
        stopTarget.set(symbol, 0);
        urgent = true;
      }
    }
    if (urgent) return ordersToward(state, stopTarget, true);
    if (pendingBuys) return ordersToward(state, smoothedTarget, false);
    if (state.seq % DECIDE_EVERY !== 0) {
      // Guardrail insurance: at least 8 filled trades. The opening basket is
      // 7; if somehow nothing else has traded by bar 40, nudge the largest
      // position by a small trim so the minimum is met well before the end.
      if (state.seq >= 40 && filledTrades < 8 && state.positions.size > 0) {
        const [symbol, pos] = [...state.positions].sort((a, b) => Number(b[1].cost) - Number(a[1].cost))[0]!;
        const qty = BigInt(Math.max(1, Math.floor(Number(pos.qty) * 0.05)));
        return [{ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIP_BPS }];
      }
      return [];
    }
    return ordersToward(state, smoothedTarget, false);
  },
});
