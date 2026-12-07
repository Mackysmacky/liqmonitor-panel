// js/mock.js – realistisk fejkdata med EXAKT samma API/events som feeds.js.
// Används av main.js när URL:en innehåller ?mock=1 (utveckling utan nätverk).
// Innehåller ingen localStorage/sessionStorage/cookie.

const TF_SEC = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600 };

const EX = ['okx', 'binanceFut', 'binanceSpot', 'bybit', 'kraken'];
const EX_WEIGHT = { okx: 0.42, binanceFut: 0.3, bybit: 0.14, binanceSpot: 0.09, kraken: 0.05 };

function rnd(min, max) { return min + Math.random() * (max - min); }
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }
function round1(v) { return Math.round(v * 10) / 10; }
function round2(v) { return Math.round(v * 100) / 100; }

function splitByEx(total) {
  // Fördela ett totalbelopp över börserna med lite slump – används för byEx-fältet.
  const byEx = {};
  let left = 1;
  const keys = EX.slice();
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const share = i === keys.length - 1 ? left : Math.min(left, EX_WEIGHT[k] * rnd(0.55, 1.6));
    if (share > 0.001) byEx[k] = Math.round(total * share);
    left -= share;
    if (left <= 0) break;
  }
  const sum = Object.values(byEx).reduce((a, b) => a + b, 0);
  if (sum > 0 && byEx.okx) byEx.okx += total - sum;
  return byEx;
}

function generateCandles(tf, endPrice = 46150) {
  const step = TF_SEC[tf] || 300;
  const n = 300;
  const nowSec = Math.floor(Date.now() / 1000);
  const lastTime = Math.floor(nowSec / step) * step;

  // Baslinje ~1,2 % under slutpriset + svag cyklisk rörelse (ingen integrerad drift).
  const startPrice = endPrice * 0.988;
  const raw = [];
  let prevClose = startPrice;
  for (let i = 0; i < n; i++) {
    const t = lastTime - (n - 1 - i) * step;
    const p = i / (n - 1);
    const baseline = startPrice + (endPrice - startPrice) * p;
    const cycle = Math.sin(i / 13) * 16 + Math.sin(i / 41 + 1.2) * 26 + Math.sin(i / 7 + 0.4) * 9;
    const close = baseline + cycle + rnd(-1, 1) * endPrice * 0.00045;
    const open = prevClose;
    const high = Math.max(open, close) + Math.random() * endPrice * 0.0004;
    const low = Math.min(open, close) - Math.random() * endPrice * 0.0004;
    const volume = Math.abs(close - open) / endPrice * 5200 + rnd(16, 90) + (Math.random() < 0.06 ? rnd(70, 170) : 0);
    raw.push({ time: t, open, high, low, close, volume });
    prevClose = close;
  }
  // Justera sista stängningen exakt till endPrice utan att ändra formen nämnvärt.
  const delta = endPrice - raw[raw.length - 1].close;
  return raw.map((c, i) => {
    const shift = delta * (i / (raw.length - 1));
    return {
      time: c.time,
      open: round1(c.open + shift),
      high: round1(c.high + shift),
      low: round1(c.low + shift),
      close: round1(c.close + shift),
      volume: round2(c.volume),
    };
  });
}

function generateOI(tf, candles) {
  const step = tf === '1m' ? 300 : TF_SEC[tf] || 300; // 1m använder 5m-data enligt kontraktet
  const last = candles[candles.length - 1].time;
  const n = 288;
  const series = [];
  let oi = 3.05e9;
  for (let i = 0; i < n; i++) {
    const t = last - (n - 1 - i) * step;
    const trend = i / n * 0.055e9;
    // Extra OI-påbyggnad senaste ~2,5 h ger färska positioner och därmed
    // likvidationszoner nära nupriset (syns i heatmappen).
    const rampStart = n - 30;
    const ramp = i >= rampStart ? ((i - rampStart) / (n - 1 - rampStart)) * 0.045e9 : 0;
    oi = 3.0e9 + trend + ramp + Math.sin(i / 9) * 0.05e9 + Math.sin(i / 31) * 0.07e9 + rnd(-0.018e9, 0.018e9);
    series.push({ time: t, oiUsd: Math.round(oi), oiBtc: round1(oi / 46150) });
  }
  return series;
}

// Stora väggar (pris -> USD) som ligger kvar och ger igenkännbar bild.
const WALL_PLAN = [
  { price: 45780, usd: 12_400_000, ex: 'bybit', side: 'bid' },
  { price: 46020, usd: 3_150_000, ex: 'binanceFut', side: 'bid' },
  { price: 45210, usd: 6_800_000, ex: 'okx', side: 'bid' },
  { price: 44890, usd: 2_250_000, ex: 'kraken', side: 'bid' },
  { price: 46788, usd: 8_600_000, ex: 'binanceFut', side: 'ask' },
  { price: 47240, usd: 5_400_000, ex: 'bybit', side: 'ask' },
  { price: 46480, usd: 2_150_000, ex: 'okx', side: 'ask' },
  { price: 47610, usd: 3_400_000, ex: 'binanceSpot', side: 'ask' },
];

export function createMockFeeds(opts = {}) {
  const handlers = new Map();
  let tf = opts.timeframe || '5m';
  let bucket = 10;
  let whaleUsd = 250_000;
  let timer = null;
  let running = false;
  let tick = 0;

  let mid = 46150;
  let candles = generateCandles(tf, 46150);
  let oiHistory = generateOI(tf, candles);
  let lastCandleTime = candles[candles.length - 1].time;
  const startedAt = Date.now();

  const on = (event, handler) => {
    if (!handlers.has(event)) handlers.set(event, new Set());
    handlers.get(event).add(handler);
    return () => handlers.get(event).delete(handler);
  };
  const emit = (event, payload) => {
    const set = handlers.get(event);
    if (set) for (const h of set) { try { h(payload); } catch (e) { console.error(e); } }
  };

  const status = {
    okx: { ok: true, lastTs: 0, msg: 'ljus 5 min + hel orderbok' },
    binanceFut: { ok: true, lastTs: 0, msg: 'affärer + likvidationer' },
    binanceSpot: { ok: true, lastTs: 0, msg: 'orderbok 5 000 nivåer' },
    bybit: { ok: true, lastTs: 0, msg: 'orderbok 1 000 nivåer' },
    kraken: { ok: true, lastTs: 0, msg: 'orderbok BTC/USD' },
  };
  const getStatus = () => JSON.parse(JSON.stringify(status));

  function buildBook() {
    const bids = [];
    const asks = [];
    const drift = Math.sin(tick / 40) * 22;
    mid = round1(46150 + drift + Math.sin(tick / 9) * 5);

    const push = (side, price, usd) => {
      if (usd <= 0) return;
      const byEx = splitByEx(usd);
      (side === 'bid' ? bids : asks).push({ price, usd: Math.round(usd), byEx });
    };

    for (let p = Math.floor((mid - bucket) / bucket) * bucket; p >= mid * 0.966; p -= bucket) {
      const dist = (mid - p) / mid;
      let usd = rnd(90_000, 520_000) * (1 + dist * 12);
      const plan = WALL_PLAN.find((w) => w.side === 'bid' && w.price === p);
      if (plan) usd = plan.usd * (1 + Math.sin(tick / 7 + p) * 0.04);
      push('bid', p, usd);
    }
    for (let p = Math.ceil((mid + bucket) / bucket) * bucket; p <= mid * 1.034; p += bucket) {
      const dist = (p - mid) / mid;
      let usd = rnd(90_000, 500_000) * (1 + dist * 12);
      // Spoof-vägg nära priset som dras efter ~35 s (demonstrerar statusen "dragen").
      if (p === 46180) usd = Date.now() - startedAt > 35_000 ? rnd(90_000, 190_000) : rnd(2_400_000, 2_900_000);
      const plan = WALL_PLAN.find((w) => w.side === 'ask' && w.price === p);
      if (plan) usd = plan.usd * (1 + Math.sin(tick / 6 + p) * 0.05);
      push('ask', p, usd);
    }
    // Se till att planerade väggar finns med rätt börsprofil.
    for (const w of WALL_PLAN) {
      const arr = w.side === 'bid' ? bids : asks;
      let lvl = arr.find((l) => l.price === w.price);
      if (!lvl) { lvl = { price: w.price, usd: 0, byEx: {} }; arr.push(lvl); }
      const target = w.usd * (1 + Math.sin(tick / 7 + w.price) * 0.05);
      lvl.usd = Math.max(lvl.usd, Math.round(target));
      lvl.byEx = { [w.ex]: Math.round(lvl.usd * 0.62), okx: Math.round(lvl.usd * 0.2), binanceSpot: Math.round(lvl.usd * 0.18) };
    }
    bids.sort((a, b) => b.price - a.price);
    asks.sort((a, b) => a.price - b.price);
    return { ts: Date.now(), mid, bids, asks };
  }

  function emitStatus() {
    const now = Date.now();
    status.okx.lastTs = now;
    status.binanceFut.lastTs = now - Math.floor(rnd(0, 400));
    status.binanceSpot.lastTs = now - Math.floor(rnd(0, 900));
    status.bybit.lastTs = now - Math.floor(rnd(0, 1200));
    status.kraken.lastTs = now - Math.floor(rnd(0, 2600));
    const s = getStatus();
    emit('status', s);
    if (typeof opts.onStatus === 'function') opts.onStatus(s);
  }

  function emitTrade() {
    const side = Math.random() < 0.52 ? 'buy' : 'sell';
    const usd = Math.round(Math.pow(10, rnd(5.4, 6.7))); // 250k – 5M
    const price = round1(mid + rnd(-14, 14));
    emit('trade', { ts: Date.now(), ex: pick(['okx', 'binanceFut', 'bybit', 'okx', 'kraken']), side, price, usd });
  }

  function emitLiq() {
    const side = Math.random() < 0.55 ? 'long' : 'short';
    const price = round1(side === 'long' ? mid - rnd(20, 340) : mid + rnd(20, 340));
    const usd = Math.round(Math.pow(10, rnd(4.3, 6.1))); // 20k – 1.2M
    emit('liq', { ts: Date.now(), ex: pick(['okx', 'bybit', 'binanceFut']), side, price, usd });
  }

  function emitOi() {
    const last = oiHistory[oiHistory.length - 1];
    const jitter = rnd(-0.004e9, 0.004e9);
    emit('oi', { time: Math.floor(Date.now() / 1000), oiUsd: Math.round(last.oiUsd + jitter), oiBtc: round1((last.oiUsd + jitter) / mid) });
  }

  function tickOnce() {
    tick++;
    const delta = rnd(-18, 18);
    mid = round1(Math.max(43000, mid + delta));

    // Live-candle: uppdatera sista candles high/low/close.
    const c = candles[candles.length - 1];
    c.close = mid;
    c.high = Math.max(c.high, mid);
    c.low = Math.min(c.low, mid);
    c.volume = round2(c.volume + rnd(0.05, 0.9));
    emit('candle', { ...c });

    // Ny candle när tiden passerat intervallet.
    const step = TF_SEC[tf];
    const nowSec = Math.floor(Date.now() / 1000);
    const bucketTime = Math.floor(nowSec / step) * step;
    if (bucketTime > lastCandleTime) {
      lastCandleTime = bucketTime;
      const nc = { time: bucketTime, open: mid, high: mid, low: mid, close: mid, volume: 0.4 };
      candles.push(nc);
      candles = candles.slice(-400);
      emit('candle', { ...nc });
      emit('candles', candles.map((x) => ({ ...x })));
    }
  }

  const start = () => {
    if (running) return;
    running = true;
    emit('status', getStatus());
    emit('candles', candles.map((c) => ({ ...c })));
    emit('oiHistory', oiHistory.map((p) => ({ ...p })));
    emit('oi', { ...oiHistory[oiHistory.length - 1] });
    emit('book', buildBook());
    emitStatus();

    timer = setInterval(() => {
      if (!running) return;
      tickOnce();
      const s = Math.floor(tick);
      emit('book', buildBook());
      if (s % 5 === 0) emitOi();
      if (Math.random() < 0.55) emitTrade();
      if (s % 8 === 0) emitLiq();
      if (s % 15 === 0) emitStatus();
    }, 1000);
  };

  const stop = () => {
    running = false;
    if (timer) clearInterval(timer);
    timer = null;
  };

  const setTimeframe = (next) => {
    if (!TF_SEC[next]) return;
    tf = next;
    candles = generateCandles(tf, mid);
    lastCandleTime = candles[candles.length - 1].time;
    oiHistory = generateOI(tf, candles);
    emit('candles', candles.map((c) => ({ ...c })));
    emit('oiHistory', oiHistory.map((p) => ({ ...p })));
    emit('oi', { ...oiHistory[oiHistory.length - 1] });
  };

  const setBucket = (n) => { if (Number.isFinite(n) && n > 0) bucket = n; };
  const setWhaleUsd = (n) => { if (Number.isFinite(n) && n > 0) whaleUsd = n; };

  return { start, stop, setTimeframe, on, getStatus, setBucket, setWhaleUsd };
}

// ---------------------------------------------------------------------------
// Demo-Brief för Beslut-panelen – exakt samma form som analytics.buildBrief.
// Används av test/brief_preview.html och kan återanvändas för ?mock=1.
// opts: { dir: 'upp' | 'ner' | 'neutral', withTrade: boolean, price: number }
// ---------------------------------------------------------------------------
export function mockBrief(opts = {}) {
  const price = Number.isFinite(opts.price) ? opts.price : 46216.4;
  const dir = opts.dir === 'upp' || opts.dir === 'neutral' ? opts.dir : 'ner';
  const withTrade = opts.withTrade !== false;
  const dist = (p) => Math.round(((p - price) / price) * 10000) / 100;

  const mode = opts.mode === 'swing' ? 'swing' : 'intraday';
  const tierOf = (usd) => (usd >= 1e7
    ? { key: 'stor', label: 'STOR', isBig: true }
    : usd >= 2e6
      ? { key: 'medel', label: 'MEDEL', isBig: false }
      : { key: 'liten', label: 'LITEN', isBig: false });
  const preset = {
    ner: {
      conv: 62,
      sentence: 'Närmaste köpvägg på 45 950 lockar 0,58 % bort och säljväggen 46 320 håller – 3 av 5 signaler pekar ner.',
      scenarios: [
        { key: 'up', label: 'Upp', prob: 22, target: 46380, distPct: dist(46380) },
        { key: 'down', label: 'Ner', prob: 62, target: 45950, distPct: dist(45950) },
        { key: 'chop', label: 'Sidledes', prob: 16, target: null, distPct: 0 },
      ],
      trade: {
        kind: 'mot-mål',
        dir: 'short',
        label: 'Mot köpvägg 45 950',
        entry: price,
        sl: 46380,
        tp1: 45972,
        tp2: 45860,
        rr: 1.8,
        invalidation: 'Stäng om ett 5m-ljus stänger över 46 380.',
        checklist: [
          { ok: true, text: 'Riktning stämmer med lutningen (ner 62 %)' },
          { ok: true, text: 'Målet ligger minst 0,15 % bort' },
          { ok: true, text: 'Väggen är inte dragen (fejk)' },
          { ok: true, text: 'Vinst mot risk minst 1,5' },
          { ok: false, text: 'Ingen stark motvägg mellan ingång och mål' },
        ],
        why: 'Köpvägg $5,0M på 45 950 ligger 0,58 % bort; målet sätts före väggen med 0,05 % marginal.',
      },
      chips: [
        { key: 'trend', label: 'Trend', dir: 'down', weight: 1, detail: 'Pris under snitt 20 som ligger under snitt 50.' },
        { key: 'book', label: 'Orderbok', dir: 'down', weight: 1, detail: 'Säljsidan 12 % tyngre inom 0,5 % av priset.' },
        { key: 'flow', label: 'Valflöde', dir: 'up', weight: 1, detail: 'Netto +$1,2M köp senaste 15 min (9 affärer).' },
        { key: 'walls', label: 'Väggar', dir: 'down', weight: 0.8, detail: 'Säljvägg 46 320 ($4,1M) starkare än köpvägg 46 090 ($2,8M).' },
        { key: 'liq', label: 'Likvidation', dir: 'down', weight: 0.8, detail: 'Köpares tvångsförsäljningar $7,4M under 45 950.' },
      ],
    },
    upp: {
      conv: 57,
      sentence: 'Säljväggen på 46 480 är tunn och köpväggen 46 090 håller – 3 av 5 signaler pekar upp.',
      scenarios: [
        { key: 'up', label: 'Upp', prob: 57, target: 46500, distPct: dist(46500) },
        { key: 'down', label: 'Ner', prob: 27, target: 45920, distPct: dist(45920) },
        { key: 'chop', label: 'Sidledes', prob: 16, target: null, distPct: 0 },
      ],
      trade: {
        kind: 'studs',
        dir: 'long',
        label: 'Studs mot köpvägg 46 090',
        entry: price,
        sl: 46060,
        tp1: 46480,
        tp2: 46580,
        rr: 2.1,
        invalidation: 'Stäng om ett 5m-ljus stänger under 46 060.',
        checklist: [
          { ok: true, text: 'Riktning stämmer med lutningen (upp 57 %)' },
          { ok: true, text: 'Målet ligger minst 0,15 % bort' },
          { ok: true, text: 'Väggen är inte dragen (fejk)' },
          { ok: true, text: 'Vinst mot risk minst 1,5' },
          { ok: true, text: 'Ingen stark motvägg mellan ingång och mål' },
        ],
        why: 'Köpvägg $2,8M på 46 090 håller; första mål är säljväggen 46 480 som är tunn.',
      },
      chips: [
        { key: 'trend', label: 'Trend', dir: 'up', weight: 1, detail: 'Pris över snitt 20 som ligger över snitt 50.' },
        { key: 'book', label: 'Orderbok', dir: 'up', weight: 1, detail: 'Köpsidan 9 % tyngre inom 0,5 % av priset.' },
        { key: 'flow', label: 'Valflöde', dir: 'up', weight: 1, detail: 'Netto +$2,4M köp senaste 15 min (11 affärer).' },
        { key: 'walls', label: 'Väggar', dir: 'up', weight: 0.8, detail: 'Köpvägg 46 090 ($2,8M) starkare än säljvägg 46 480 ($1,9M).' },
        { key: 'liq', label: 'Likvidation', dir: 'flat', weight: 0.8, detail: 'Jämnt fördelade zoner inom 1,5 %.' },
      ],
    },
    neutral: {
      conv: 41,
      sentence: 'Priset ligger mitt emellan två ungefär lika tunga väggar – signalerna delar sig.',
      scenarios: [
        { key: 'up', label: 'Upp', prob: 31, target: 46500, distPct: dist(46500) },
        { key: 'down', label: 'Ner', prob: 29, target: 45950, distPct: dist(45950) },
        { key: 'chop', label: 'Sidledes', prob: 40, target: null, distPct: 0 },
      ],
      trade: null,
      chips: [
        { key: 'trend', label: 'Trend', dir: 'flat', weight: 1, detail: 'Snitt 20 och snitt 50 går ihop.' },
        { key: 'book', label: 'Orderbok', dir: 'up', weight: 1, detail: 'Köpsidan 6 % tyngre inom 0,5 % av priset.' },
        { key: 'flow', label: 'Valflöde', dir: 'flat', weight: 1, detail: 'För få affärer för att väga (2 st).' },
        { key: 'walls', label: 'Väggar', dir: 'down', weight: 0.8, detail: 'Säljvägg 46 320 ($4,1M) mot köpvägg 46 090 ($3,8M).' },
        { key: 'liq', label: 'Likvidation', dir: 'flat', weight: 0.8, detail: 'Zoner på båda sidor.' },
      ],
    },
  }[dir];

  const ladderLevels = [
    { price: 46480, usd: 6.2e6, kind: 'Vägg', ex: 'okx', strength: 1 },
    { price: 46320, usd: 4.1e6, kind: 'Vägg', ex: 'bybit', strength: 0.66 },
    { price: 46290, usd: 2.4e6, kind: 'Likv.', ex: 'binanceFut', strength: 0.38 },
    { price: 46250, usd: 1.1e6, kind: 'POC', ex: 'okx', strength: 0.18 },
    { price: 46140, usd: 2.8e6, kind: 'Vägg', ex: 'kraken', strength: 0.45 },
    { price: 46090, usd: 3.2e6, kind: 'Likv.', ex: 'bybit', strength: 0.52 },
    { price: 45950, usd: 5.0e6, kind: 'Vägg', ex: 'okx', strength: 0.81 },
    { price: 45880, usd: 7.4e6, kind: 'Likv.', ex: 'binanceFut', strength: 1 },
    { price: 45800, usd: 0.9e6, kind: 'POC', ex: 'okx', strength: 0.14 },
  ].map((r) => ({ ...r, distPct: dist(r.price), side: r.price > price ? 'up' : 'down' }));

  const certainty = preset.conv >= 60 ? 'måttlig' : 'svag';
  const nSig = preset.chips.filter((c) => c.dir === (dir === 'upp' ? 'up' : dir === 'ner' ? 'down' : 'flat')).length;
  return {
    price,
    // SPEC3: närmaste väntande ordrar inom 1,5 % (demo-värden, samma form som analytics.waitingOrders).
    mode: {
      key: mode,
      label: mode === 'swing' ? 'Swing' : 'Intradag',
      bandPct: mode === 'swing' ? 5 : 1.5,
      tp1MaxPct: mode === 'swing' ? 4 : 1.2,
      tp2MaxPct: mode === 'swing' ? 7 : 2,
      horizonMin: mode === 'swing' ? 2880 : 60,
      horizonBars: mode === 'swing' ? 48 : 12,
      bigUsd: 1e7,
    },
    waiting: {
      sell: { price: 46320, usd: 6.4e5, distPct: dist(46320), ex: 'bybit', owner: 'val', ageSec: 420, tier: tierOf(6.4e5), isBig: false },
      buy: { price: 46140, usd: 2.8e6, distPct: dist(46140), ex: 'kraken', owner: 'val', ageSec: 300, tier: tierOf(2.8e6), isBig: false },
      sellBiggest: { price: 46480, usd: 1.24e7, distPct: dist(46480), ex: 'okx', owner: 'inst', ageSec: 1500, tier: tierOf(1.24e7), isBig: true },
      buyBiggest: { price: 45950, usd: 1.12e7, distPct: dist(45950), ex: 'okx', owner: 'inst', ageSec: 1260, tier: tierOf(1.12e7), isBig: true },
      bigSell: { price: 46480, usd: 1.24e7, distPct: dist(46480), ex: 'okx', owner: 'inst', ageSec: 1500, tier: tierOf(1.24e7), isBig: true },
      bigBuy: { price: 45950, usd: 1.12e7, distPct: dist(45950), ex: 'okx', owner: 'inst', ageSec: 1260, tier: tierOf(1.12e7), isBig: true },
      sellTotalUsd: 10.3e6,
      buyTotalUsd: 7.8e6,
      bandPct: mode === 'swing' ? 5 : 1.5,
      text: 'Närmaste säljare väntar på 46 320 ($0,6M, liten). Stor säljorder (10M+) på 46 480 ($12,4M).',
    },
    evidence: {
      waiting: { label: 'VERIFIERAT', text: 'Demo-data. I skarpt läge: riktiga ordrar i öppna orderböcker.' },
      who: { label: 'EXPERIMENTELLT', text: 'Volymen är riktig; gruppindelningen är en tumregel på orderstorlek och ålder.' },
      bias: { label: 'EXPERIMENTELLT', text: 'Närmaste nivå först stämde 64 % av 32 fall (12 ljus framåt).' },
      plan: { label: 'EXPERIMENTELLT', text: 'Nivåerna är riktiga ordrar; chansen är historik.' },
      sizing: { label: 'EXPERIMENTELLT', text: 'Väger fyra delar (stora ordrar, flöde, lutning, scenarier) – inte testad mot utfall.' },
    },
    bias: {
      dir,
      conviction: preset.conv,
      headline: 'Lutning: ' + (dir === 'upp' ? 'UPP' : dir === 'ner' ? 'NER' : 'NEUTRAL') + ' ' + preset.conv + ' %',
      sentence: preset.sentence,
      certainty,
      short: dir === 'neutral' ? 'Kan inte avgöras – signalerna tar ut varandra.' : `Lutar ${certainty === 'svag' ? 'svagt ' : ''}${dir} – ${nSig} av 5 signaler.`,
    },
    scenarios: preset.scenarios,
    horizon: { minutes: 60, text: 'nästa timme' },
    confidence: dir === 'ner' ? 4 : dir === 'upp' ? 3 : 2,
    trade: withTrade ? preset.trade : null,
    noTrade: withTrade ? null : dir === 'neutral'
      ? 'Inget läge: lutningen är neutral och målen ligger för nära varandra.'
      : 'Inget läge: vinsten är för liten mot risken och målen ligger för nära.',
    ladder: { rows: ladderLevels, nearestUp: 46480, nearestDown: 46140 },
    chips: preset.chips,
    backtest: {
      samples: 32,
      hits: 20,
      hitRate: 0.64,
      avgBars: 5.4,
      horizonBars: 12,
      pivotSpan: 5,
      note: 'Närmaste nivå först: 64 % rätt (32 fall, 12 ljus horisont)',
    },
    notes: ['Källor: OKX, Bybit, Kraken (orderbok) · likvidationszoner från volymproxy – grovt estimat'],
  };
}
