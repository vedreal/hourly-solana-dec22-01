// Local validation harness (not run by the grader): drives main.ts through
// the bars-replay protocol against (a) the kit dev window and its rolling
// 72-bar slices and (b) seeded synthetic regimes, with a fills simulator
// (next-bar open, 10 bps fee, 5 bps slippage, constant-product impact from
// pool depth, end flatten with costs) and equal-weight buy-and-hold as the
// reference. Usage: node backtest.mjs <kit-dir>
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const kit = process.argv[2];
const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const CAPITAL = 10_000; // USDC
const FEE = 0.001, SLIP = 0.0005;

function loadDev() {
  const manifest = JSON.parse(readFileSync(join(kit, 'dataset/manifest.json'), 'utf8'));
  const data = {};
  for (const s of manifest.symbols) {
    const rows = gunzipSync(readFileSync(join(kit, 'dataset', s.file))).toString().trim().split('\n').map((l) => JSON.parse(l));
    data[s.symbol] = {
      priceScale: s.price_scale, qtyScale: s.qty_scale,
      bars: rows.map((r) => ({
        t: r.t, o: Number(r.o) / 10 ** s.price_scale, c: Number(r.c) / 10 ** s.price_scale,
        oDepth: r.o_depth.map((d) => Number(d) / 1e6), cDepth: r.c_depth.map((d) => Number(d) / 1e6),
        raw: r,
      })),
    };
  }
  return data;
}

// One simulation: barsBySymbol[sym] = [{o,c,oDepth,cDepth}], all same length.
// Returns {ret, maxDD, trades} for the bot and for buy-and-hold.
async function simulate(data, offset, length) {
  const n = length;
  const price = (sym, i, k) => data[sym].bars[offset + i][k];
  // --- buy-and-hold reference (equal slice bought at bar 1 open) ---
  let bh = 0;
  for (const sym of SYMBOLS) {
    const spend = CAPITAL / SYMBOLS.length;
    const impact = spend / data[sym].bars[offset + 1].oDepth.reduce((a, d) => a + 1 / (1 / d), 0) * 0
      + spend * data[sym].bars[offset + 1].oDepth.reduce((a, d) => a + 1 / d, 0);
    const buyPx = price(sym, 1, 'o') * (1 + SLIP + impact);
    const qty = (spend * (1 - FEE)) / buyPx;
    const last = data[sym].bars[offset + n - 1];
    const sellImpact = qty * last.c * last.cDepth.reduce((a, d) => a + 1 / d, 0);
    bh += qty * last.c * (1 - SLIP - sellImpact) * (1 - FEE);
  }
  const bhRet = bh / CAPITAL - 1;

  // --- bot subprocess ---
  const child = spawn('node', [join(here, 'main.ts')], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = '';
  const replies = [];
  let notify = null;
  child.stdout.on('data', (d) => {
    buf += d;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
      if (line.trim()) { replies.push(JSON.parse(line)); if (notify) { const f = notify; notify = null; f(); } }
    }
  });
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
  const nextReply = async (seq) => {
    while (!replies.some((r) => r.seq === seq)) await new Promise((res) => { notify = res; });
    return replies.find((r) => r.seq === seq);
  };

  send({
    type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '1',
    symbols: SYMBOLS.map((symbol) => ({ symbol, mint: 'x', price_scale: data[symbol].priceScale, qty_scale: data[symbol].qtyScale })),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: String(CAPITAL * 1e6) },
    bar_interval: '1h', first_close_ms: 0,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' }, latency_bars: 1,
  });

  let cash = CAPITAL;
  const pos = new Map(); // sym -> {qty (units), cost $}
  let pending = []; // orders decided last bar, fill at this bar's open
  let trades = 0, peak = CAPITAL, maxDD = 0;
  const equityAt = (i) => cash + [...pos].reduce((a, [sym, p]) => a + p.qty * price(sym, i, 'c'), 0);

  for (let i = 0; i < n; i++) {
    const fills = [];
    for (const o of pending) {
      const bar = data[o.symbol].bars[offset + i];
      if (o.side === 'buy') {
        const spend = Math.min(Number(o.notional_quote_units) / 1e6, cash);
        const impact = spend * bar.oDepth.reduce((a, d) => a + 1 / d, 0);
        const px = bar.o * (1 + SLIP + impact);
        const qty = (spend * (1 - FEE)) / px;
        cash -= spend; trades++;
        const p = pos.get(o.symbol) ?? { qty: 0, cost: 0 };
        p.qty += qty; p.cost += spend; pos.set(o.symbol, p);
        fills.push({ client_id: o.client_id, symbol: o.symbol, side: 'buy', status: 'filled', reason: null, decided_bar: i - 1, fill_bar: i, price: '0', qty: '0', notional_quote_units: String(Math.round(spend * 1e6)), fee_quote_units: '0' });
      } else {
        const p = pos.get(o.symbol);
        if (!p) continue;
        const qty = Math.min(Number(o.qty) / 10 ** data[o.symbol].qtyScale, p.qty);
        const impact = qty * bar.o * bar.oDepth.reduce((a, d) => a + 1 / d, 0);
        const proceeds = qty * bar.o * (1 - SLIP - impact) * (1 - FEE);
        cash += proceeds; trades++;
        p.cost *= p.qty > 0 ? (p.qty - qty) / p.qty : 0; p.qty -= qty;
        if (p.qty <= 1e-12) pos.delete(o.symbol);
        fills.push({ client_id: o.client_id, symbol: o.symbol, side: 'sell', status: 'filled', reason: null, decided_bar: i - 1, fill_bar: i, price: '0', qty: '0', notional_quote_units: String(Math.round(proceeds * 1e6)), fee_quote_units: '0' });
      }
    }
    pending = [];
    const eq = equityAt(i);
    peak = Math.max(peak, eq); maxDD = Math.max(maxDD, 1 - eq / peak);
    send({
      type: 'batch', seq: i, t: i * 3600000,
      bars: SYMBOLS.map((sym) => {
        const b = data[sym].bars[offset + i];
        const ps = data[sym].priceScale;
        const enc = (x) => String(Math.round(x * 10 ** ps));
        return { symbol: sym, t: i * 3600000, o: enc(b.o), h: enc(Math.max(b.o, b.c)), l: enc(Math.min(b.o, b.c)), c: enc(b.c), v: null, o_depth: b.oDepth.map((d) => String(Math.round(d * 1e6))), c_depth: b.cDepth.map((d) => String(Math.round(d * 1e6))) };
      }),
      fills,
      account: {
        cash_quote_units: String(Math.round(cash * 1e6)),
        positions: [...pos].map(([symbol, p]) => ({ symbol, qty: String(Math.round(p.qty * 10 ** data[symbol].qtyScale)), cost_quote_units: String(Math.round(p.cost * 1e6)) })),
        equity_quote_units: String(Math.round(eq * 1e6)),
      },
    });
    const reply = await nextReply(i);
    if (i < n - 1) pending = reply.orders;
  }
  // flatten at last close with costs
  let final = cash;
  for (const [sym, p] of pos) {
    const last = data[sym].bars[offset + n - 1];
    const impact = p.qty * last.c * last.cDepth.reduce((a, d) => a + 1 / d, 0);
    final += p.qty * last.c * (1 - SLIP - impact) * (1 - FEE);
  }
  send({ type: 'done', seq: n, reason: 'end_of_data', account: { cash_quote_units: String(Math.round(final * 1e6)), positions: [], equity_quote_units: String(Math.round(final * 1e6)) } });
  child.stdin.end();
  await new Promise((res) => child.on('exit', res));
  return { ret: final / CAPITAL - 1, bhRet, maxDD, trades };
}

// Seeded synthetic regimes: one-factor paths, persistent idiosyncratic drift.
function synthetic(regime, seed, bars = 72) {
  let s = seed * 2654435761 % 4294967296;
  const rnd = () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
  const gauss = () => (rnd() + rnd() + rnd() + rnd() - 2) * 1.7;
  const vols = { FARTCOIN: 0.011, JITOSOL: 0.0064, POPCAT: 0.010, RAY: 0.0098, SOL: 0.0064, WETH: 0.0055, WIF: 0.0094 };
  const betas = { FARTCOIN: 1.5, JITOSOL: 1.0, POPCAT: 1.4, RAY: 1.4, SOL: 1.0, WETH: 0.8, WIF: 1.3 };
  const driftAt = (i) => {
    switch (regime) {
      case 'bull': return 0.0035;
      case 'bear': return -0.003;
      case 'chop': return 0.0022 * Math.sin(i / 7);
      case 'crash-recovery': return i < 18 ? -0.011 : 0.0045;
      case 'melt-up': return 0.007;
      case 'slow-bleed': return -0.0014;
      case 'v-shape': return i < 36 ? -0.0045 : 0.0055;
      case 'whipsaw': return (Math.floor(i / 9) % 2 === 0 ? 0.004 : -0.004);
      default: return 0;
    }
  };
  const data = {};
  const idioDrift = {};
  for (const sym of SYMBOLS) idioDrift[sym] = gauss() * 0.0012;
  const px = {}; for (const sym of SYMBOLS) px[sym] = 100;
  for (const sym of SYMBOLS) data[sym] = { priceScale: 8, qtyScale: 6, bars: [] };
  for (let i = 0; i < bars; i++) {
    const factor = gauss() * 0.005;
    for (const sym of SYMBOLS) {
      if (i % 12 === 0) idioDrift[sym] = idioDrift[sym] * 0.6 + gauss() * 0.0012;
      const r = betas[sym] * (driftAt(i) + factor) + idioDrift[sym] + gauss() * vols[sym] * 0.55;
      const o = px[sym];
      px[sym] = o * Math.exp(r);
      data[sym].bars.push({ t: i, o, c: px[sym], oDepth: [3e6, 9.5e6], cDepth: [3e6, 9.5e6] });
    }
  }
  return data;
}

const pct = (x) => (x * 100).toFixed(2) + '%';
const dev = loadDev();
const full = await simulate(dev, 0, 136);
console.log(`dev full 136 bars: bot ${pct(full.ret)} (maxDD ${pct(full.maxDD)}, ${full.trades} trades) vs B&H ${pct(full.bhRet)}`);
let wins = 0, slices = 0, botSum = 0, bhSum = 0;
for (let off = 0; off + 72 <= 136; off += 4) {
  const r = await simulate(dev, off, 72);
  slices++; botSum += r.ret; bhSum += r.bhRet; if (r.ret > r.bhRet) wins++;
}
console.log(`dev rolling 72-bar slices (${slices}): bot mean ${pct(botSum / slices)} vs B&H ${pct(bhSum / slices)}, beat ${wins}/${slices}`);

const regimes = ['bull', 'bear', 'chop', 'crash-recovery', 'melt-up', 'slow-bleed', 'v-shape', 'whipsaw'];
let totBot = 0, totBh = 0, totWins = 0, totN = 0;
for (const regime of regimes) {
  let b = 0, h = 0, w = 0, dd = 0, tr = 0; const N = 25;
  for (let seed = 1; seed <= N; seed++) {
    const r = await simulate(synthetic(regime, seed * 7919 + regime.length), 0, 72);
    b += r.ret; h += r.bhRet; dd += r.maxDD; tr += r.trades; if (r.ret > r.bhRet) w++;
  }
  console.log(`${regime.padEnd(15)} bot ${pct(b / N).padStart(8)} vs B&H ${pct(h / N).padStart(8)}  beat ${w}/${N}  maxDD ${pct(dd / N)}  trades ${(tr / N).toFixed(0)}`);
  totBot += b; totBh += h; totWins += w; totN += N;
}
console.log(`synthetic overall: bot ${pct(totBot / totN)} vs B&H ${pct(totBh / totN)}, beat ${totWins}/${totN}`);
