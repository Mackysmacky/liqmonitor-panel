/**
 * test/spec3.test.mjs — enhetstester för SPEC 3 (fem frågor på tio sekunder).
 *
 *   node --test test/spec3.test.mjs
 *
 * Inga nätanrop, ingen DOM: alla fixtures är syntetiska och deterministiska.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MODE_PRESETS,
  modeOf,
  BIG_USD,
  MED_USD,
  orderTier,
  waitingOrders,
  touchRate,
  orderPlan,
  evidenceLabels,
  biasCertainty,
  biasShort,
  buildBrief,
  orderTicket,
} from '../js/analytics.js';

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

/** Platta ljus kring `px` med fast spann ±halfPct %. */
function flatCandles(n, px = 100, halfPct = 0.5, t0 = 1_700_000_000) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({ time: t0 + i * 300, open: px, high: px * (1 + halfPct / 100), low: px * (1 - halfPct / 100), close: px, volume: 1 });
  }
  return out;
}

/** Sinusvåg: ger både toppar och dalar, deterministiskt. */
function waveCandles(n, px = 46_000, ampPct = 0.6, t0 = 1_700_000_000) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const c = px * (1 + (Math.sin(i / 3) * ampPct) / 100);
    out.push({ time: t0 + i * 300, open: c, high: c * 1.001, low: c * 0.999, close: c, volume: 10 });
  }
  return out;
}

function wall(side, price, usd, extra = {}) {
  return { side, price, usd, topEx: 'okx', status: 'aktiv', ageSec: 30, ...extra };
}

const FORBIDDEN = /long där|short där|candle|R:R|\bPOC\b|\bSL\b|\bTP\d?\b|whale|\bLONG\b|\bSHORT\b|\bentry\b|\bstop\b|\bOI\b|\btrades?\b|\blimit(ar)?\b/i;
const ENUM_KEYS = new Set(['dir', 'kind', 'side', 'key', 'entryType', 'status', 'primary', 'action', 'owner', 'ex', 'topEx', 'certainty']);
function visibleStrings(obj) {
  const out = [];
  const walk = (v, k) => {
    if (typeof v === 'string') {
      if (!ENUM_KEYS.has(k)) out.push(v);
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, k));
    else if (v && typeof v === 'object') for (const [kk, vv] of Object.entries(v)) walk(vv, kk);
  };
  walk(obj, '');
  return out;
}

/* ------------------------------------------------------------------ */
/* waitingOrders                                                       */
/* ------------------------------------------------------------------ */

test('waitingOrders: närmaste vägg per sida inom 1,5 %, största separat, summor och svensk text', () => {
  const price = 48_000;
  const w = waitingOrders({
    price,
    walls: [
      wall('bid', 47_900, 2_000_000),
      wall('bid', 47_700, 6_700_000, { ageSec: 120 }),
      wall('bid', 47_000, 9_000_000), // 2,1 % under – utanför bandet
      wall('ask', 48_100, 1_000_000),
      wall('ask', 48_340, 2_800_000),
    ],
  });
  assert.equal(w.bandPct, 1.5);
  // Närmaste väljs före större längre bort.
  assert.equal(w.buy.price, 47_900);
  assert.equal(w.buy.usd, 2_000_000);
  assert.ok(w.buy.distPct < 0);
  assert.equal(w.buy.owner, 'val'); // ung men ≥ $400K
  assert.equal(w.buy.ex, 'okx');
  assert.equal(w.sell.price, 48_100);
  assert.ok(w.sell.distPct > 0);
  // Största inom bandet separat.
  assert.equal(w.buyBiggest.price, 47_700);
  assert.equal(w.buyBiggest.usd, 6_700_000);
  assert.equal(w.buyBiggest.owner, 'inst'); // ≥ 90 s och ≥ $250K
  assert.equal(w.buyBiggest.ageSec, 120);
  assert.equal(w.sellBiggest.price, 48_340);
  assert.ok(w.sellBiggest.distPct > 0);
  assert.equal(w.buyTotalUsd, 8_700_000);
  assert.equal(w.sellTotalUsd, 3_800_000);
  assert.equal(w.text, 'Närmaste köpare väntar på 47 900 ($2,0M, medel). Närmaste säljare väntar på 48 100 ($1,0M, liten). Ingen order över 10M inom 1,5 %.');
  assert.ok(w.text.length <= 140);
});

test('waitingOrders: dragna väggar räknas inte och saknad sida sägs rakt ut', () => {
  const w = waitingOrders({
    price: 48_000,
    walls: [wall('ask', 48_200, 9_000_000, { status: 'dragen' }), wall('bid', 47_950, 300_000)],
  });
  assert.equal(w.sell, null);
  assert.equal(w.sellBiggest, null);
  assert.equal(w.buyBiggest, null, 'samma vägg som närmaste -> null');
  assert.equal(w.sellTotalUsd, 0);
  assert.equal(w.buy.price, 47_950);
  assert.equal(w.buy.owner, null); // liten och ung = ingen etikett
  assert.match(w.text, /Ingen stor säljorder inom 1,5 % över priset\./);
});

test('waitingOrders: biggest null när närmaste också är störst, satt när en större ligger längre bort', () => {
  const same = waitingOrders({ price: 100, walls: [wall('ask', 100.5, 3e6), wall('ask', 101, 1e6)] });
  assert.equal(same.sell.price, 100.5);
  assert.equal(same.sellBiggest, null);
  const diff = waitingOrders({ price: 100, walls: [wall('ask', 100.5, 1e6), wall('ask', 101, 3e6)] });
  assert.equal(diff.sell.price, 100.5);
  assert.equal(diff.sellBiggest.price, 101);
  assert.equal(diff.sellBiggest.usd, 3e6);
});

test('waitingOrders: tål skräp och saknat pris', () => {
  const w = waitingOrders({ price: null, walls: [null, {}, { price: 'x' }] });
  assert.equal(w.buy, null);
  assert.equal(w.sell, null);
  assert.equal(w.buyBiggest, null);
  assert.equal(w.sellBiggest, null);
  assert.equal(w.buyTotalUsd, 0);
  assert.equal(typeof w.text, 'string');
  const e = waitingOrders();
  assert.equal(e.buy, null);
});

/* ------------------------------------------------------------------ */
/* touchRate                                                           */
/* ------------------------------------------------------------------ */

test('touchRate: inom spannet nås alltid, utanför aldrig', () => {
  const cs = flatCandles(60, 100, 0.5);
  const near = touchRate(cs, 0.4, 12, 'buy');
  assert.equal(near.samples, 48); // 60 − 12 ljus med helt framåtfönster
  assert.equal(near.hits, 48);
  assert.equal(near.rate, 1);
  const far = touchRate(cs, -0.8, 12, 'sell'); // tecknet ignoreras
  assert.equal(far.hits, 0);
  assert.equal(far.rate, 0);
});

test('touchRate: köp tittar på low, sälj på high', () => {
  // Stigande trappa: varje ljus 1 % över förra. Low = close, high = close×1,005.
  const cs = [];
  for (let i = 0; i < 40; i++) {
    const c = 100 * Math.pow(1.01, i);
    cs.push({ time: i * 300, open: c, high: c * 1.005, low: c, close: c });
  }
  assert.equal(touchRate(cs, 0.5, 3, 'buy').hits, 0, 'priset faller aldrig');
  assert.equal(touchRate(cs, 0.5, 3, 'sell').rate, 1, 'priset stiger alltid');
  assert.equal(touchRate(cs, 0.5, 3, 'long').hits, 0, 'long = köp');
  assert.equal(touchRate(cs, 0.5, 3, 'short').rate, 1, 'short = sälj');
});

test('touchRate: för kort historik ger 0 fall, är deterministisk', () => {
  assert.deepEqual(touchRate([], 0.3, 12, 'buy'), { rate: 0, hits: 0, samples: 0 });
  assert.deepEqual(touchRate(flatCandles(10), 0.3, 12, 'buy'), { rate: 0, hits: 0, samples: 0 });
  const cs = waveCandles(200);
  assert.deepEqual(touchRate(cs, 0.3, 12, 'buy'), touchRate(cs, 0.3, 12, 'buy'));
});

/* ------------------------------------------------------------------ */
/* orderPlan: reach, mål-tak, idle                                     */
/* ------------------------------------------------------------------ */

const planWalls = (price) => [
  wall('bid', price - 140, 5_000_000),
  wall('ask', price + 320, 6_000_000),
];

test('orderPlan: reach finns per order med hits/samples ur candles', () => {
  const price = 46_000;
  const candles = waveCandles(300, price);
  const plan = orderPlan({ price, walls: planWalls(price), atrPct: 0.2, candles, horizonBars: 12 });
  assert.ok(plan.orders.length >= 1);
  for (const o of plan.orders) {
    const r = o.reach;
    assert.ok(r, 'reach saknas');
    assert.equal(r.bars, 12);
    assert.equal(r.samples, 288);
    const tr = touchRate(candles, o.distPct, 12, o.dir === 'long' ? 'buy' : 'sell');
    assert.equal(r.hits, tr.hits);
    assert.equal(r.pct, Math.round((tr.hits / tr.samples) * 100));
    assert.ok(Number.isInteger(r.pct) && r.pct >= 0 && r.pct <= 100);
    assert.equal(r.text, `Nåddes ${r.hits} av ${r.samples} gånger senaste dygnet.`);
    assert.ok('prob' in o, 'gamla prob-fältet ska finnas kvar');
  }
});

test('orderPlan: reach.pct null när historiken är för tunn eller saknas', () => {
  const price = 46_000;
  const thin = orderPlan({ price, walls: planWalls(price), atrPct: 0.2, candles: waveCandles(30, price) });
  for (const o of thin.orders) {
    assert.equal(o.reach.pct, null);
    assert.ok(o.reach.samples < 30);
    assert.equal(o.reach.text, 'Kan inte avgöras – för lite historik.');
  }
  const none = orderPlan({ price, walls: planWalls(price), atrPct: 0.2 });
  assert.ok(none.orders.length >= 1);
  for (const o of none.orders) {
    assert.equal(o.reach.pct, null);
    assert.equal(o.reach.samples, 0);
  }
});

test('orderPlan: mål 1 högst 1,2 % och mål 2 högst 2,0 % från limit', () => {
  const price = 46_000;
  // Enda nivån på andra sidan ligger 2,5 % bort -> ska inte bli mål 1.
  const walls = [wall('bid', price - 140, 5_000_000), wall('ask', price * 1.025, 6_000_000)];
  const plan = orderPlan({ price, walls, atrPct: 0.2, expectedMovePct: 3.0, maxOrders: 3 });
  const long = plan.orders.find((o) => o.dir === 'long');
  assert.ok(long, 'köpordern ska finnas kvar');
  const d1 = (long.tp1 - long.limit) / long.limit;
  const d2 = (long.tp2 - long.limit) / long.limit;
  assert.ok(d1 > 0 && d1 <= 0.012 + 1e-6, `mål 1 ${d1 * 100} %`);
  assert.ok(Math.abs(d1 - 0.012) < 1e-4, 'reservmålet klampas till 1,2 % när förväntad rörelse är större');
  assert.ok(d2 > d1 && d2 <= 0.02 + 1e-6, `mål 2 ${d2 * 100} %`);
  for (const o of plan.orders) {
    assert.ok(Math.abs(o.tp1 - o.limit) / o.limit <= 0.012 + 1e-6);
    assert.ok(Math.abs(o.tp2 - o.limit) / o.limit <= 0.02 + 1e-6);
  }
});

test('orderPlan: reservmålet är minst 0,45 % och scenario-målet används inom 1,2 %', () => {
  const price = 46_000;
  const walls = [wall('bid', price - 140, 5_000_000)];
  const small = orderPlan({ price, walls, atrPct: 0.1, expectedMovePct: 0.1 });
  const o = small.orders[0];
  assert.ok(Math.abs((o.tp1 - o.limit) / o.limit - 0.0045) < 1e-4);
  const tgt = Math.round(price * 1.004);
  const withScen = orderPlan({ price, walls, atrPct: 0.1, scenarios: [{ key: 'up', prob: 50, target: tgt }] });
  assert.equal(withScen.orders[0].tp1, tgt);
});

test('orderPlan: idle = högsta köp-limit och lägsta sälj-limit, annars null', () => {
  const price = 46_000;
  const walls = [
    wall('bid', price - 140, 5_000_000),
    wall('bid', price - 400, 3_000_000),
    wall('ask', price + 320, 6_000_000),
  ];
  const plan = orderPlan({ price, walls, atrPct: 0.15 });
  const longs = plan.orders.filter((o) => o.dir === 'long').map((o) => o.limit);
  const shorts = plan.orders.filter((o) => o.dir === 'short').map((o) => o.limit);
  assert.ok(longs.length && shorts.length);
  assert.equal(plan.idle.low, Math.max(...longs));
  assert.equal(plan.idle.high, Math.min(...shorts));
  assert.match(plan.idle.text, /^Mellan \d[\d ]*(,\d)? och \d[\d ]*(,\d)? gör du inget\.$/);
  const oneSide = orderPlan({ price, walls: [wall('bid', price - 140, 5_000_000)], atrPct: 0.15 });
  assert.equal(oneSide.idle, null);
  assert.equal(orderPlan({}).idle, null);
});

/* ------------------------------------------------------------------ */
/* evidence, bias.short/certainty                                      */
/* ------------------------------------------------------------------ */

test('evidenceLabels: OKÄNT vid tunt underlag', () => {
  const ev = evidenceLabels({
    waiting: { buy: null, sell: null, bandPct: 1.5 },
    backtest: { samples: 12, hits: 8, hitRate: 0.67, horizonBars: 12 },
    plan: { orders: [] },
    hasBook: false,
  });
  for (const k of ['waiting', 'who', 'bias', 'plan', 'sizing']) assert.equal(ev[k].label, 'OKÄNT', k);
  assert.match(ev.bias.text, /12 av 20/);
});

test('evidenceLabels: VERIFIERAT bara för väggar, resten högst EXPERIMENTELLT, siffror i texten', () => {
  const ev = evidenceLabels({
    waiting: { buy: { price: 1, usd: 1, ex: 'okx' }, sell: null, bandPct: 1.5 },
    backtest: { samples: 45, hits: 28, hitRate: 0.62, horizonBars: 12 },
    plan: { orders: [{ reach: { pct: 41, hits: 118, samples: 288, bars: 12 } }] },
    hasBook: true,
  });
  assert.equal(ev.waiting.label, 'VERIFIERAT');
  assert.match(ev.waiting.text, /OKX/);
  assert.doesNotMatch(ev.waiting.text, /Kraken/, 'nämn bara börser som har väggarna');
  assert.equal(ev.who.label, 'EXPERIMENTELLT');
  assert.equal(ev.bias.label, 'EXPERIMENTELLT');
  assert.equal(ev.bias.text, 'Närmaste nivå först stämde 62 % av 45 fall (12 ljus framåt).');
  assert.equal(ev.plan.label, 'EXPERIMENTELLT');
  assert.match(ev.plan.text, /288 överlappande fönster, mål 1 inom 1,2 %/);
  assert.equal(ev.sizing.label, 'EXPERIMENTELLT');
  for (const k of Object.keys(ev)) {
    assert.ok(ev[k].text.length <= 110, `${k}: ${ev[k].text.length} tecken`);
    assert.ok(!['SANNOLIKT'].includes(ev[k].label));
  }
});

test('biasCertainty och biasShort: svag/måttlig/stark och max 45 tecken', () => {
  assert.equal(biasCertainty('neutral', 90, 5), 'svag');
  assert.equal(biasCertainty('ner', 40, 2), 'svag');
  assert.equal(biasCertainty('upp', 50, 3), 'måttlig');
  assert.equal(biasCertainty('upp', 65, 4), 'stark');
  assert.equal(biasCertainty('upp', 65, 3), 'måttlig');
  assert.equal(biasShort('ner', 'svag', 2), 'Lutar svagt ner – 2 av 5 signaler.');
  assert.equal(biasShort('upp', 'stark', 4), 'Lutar starkt upp – 4 av 5 signaler.');
  assert.equal(biasShort('neutral', 'svag', 1), 'Ingen tydlig lutning – 1 av 5 signaler.');
  for (const d of ['upp', 'ner', 'neutral']) {
    for (const c of ['svag', 'måttlig', 'stark']) assert.ok(biasShort(d, c, 5).length <= 45);
  }
});

/* ------------------------------------------------------------------ */
/* buildBrief: nya fält                                                */
/* ------------------------------------------------------------------ */

test('buildBrief: neutral Brief har alla nya fält med null/OKÄNT', () => {
  const b = buildBrief({});
  assert.equal(b.price, null);
  assert.equal(b.waiting.buy, null);
  assert.equal(b.waiting.sell, null);
  assert.equal(b.waiting.buyTotalUsd, 0);
  assert.equal(b.waiting.sellTotalUsd, 0);
  assert.equal(b.waiting.sellBiggest, null);
  assert.equal(b.waiting.buyBiggest, null);
  assert.equal(typeof b.waiting.text, 'string');
  assert.equal(b.bias.certainty, 'svag');
  assert.ok(b.bias.short.length > 0 && b.bias.short.length <= 45);
  assert.equal(b.plan.idle, null);
  assert.deepEqual(b.plan.orders, []);
  for (const k of ['waiting', 'who', 'bias', 'plan', 'sizing']) {
    assert.equal(b.evidence[k].label, 'OKÄNT', k);
    assert.equal(typeof b.evidence[k].text, 'string');
  }
  const b2 = buildBrief({ price: 46_000, candles: waveCandles(120) });
  assert.equal(b2.price, 46_000);
  assert.equal(b2.evidence.waiting.label, 'OKÄNT');
});

test('buildBrief: full Brief har price, waiting, reach, idle, evidence och bara svensk text', () => {
  const price = 46_000;
  const candles = waveCandles(300, price);
  const walls = [
    wall('bid', price - 140, 5_000_000, { ageSec: 200 }),
    wall('bid', price - 420, 3_000_000),
    wall('ask', price + 320, 6_000_000, { topEx: 'bybit' }),
    wall('ask', price + 180, 2_000_000, { status: 'dragen' }),
  ];
  const book = {
    mid: price,
    bids: [{ price: price - 140, usd: 5_000_000 }, { price: price - 10, usd: 100_000 }],
    asks: [{ price: price + 320, usd: 6_000_000 }, { price: price + 10, usd: 100_000 }],
  };
  const b = buildBrief({
    price,
    candles,
    walls,
    book,
    market: { atrPct: 0.2 },
    tfSec: 300,
    candidates: {
      targets: [{ kind: 'mot-mål', dir: 'short', label: 'SHORT mot köpvägg 45 860', entry: 46_000, sl: 46_050, tp1: 45_923, tp2: 45_890, rr: 1.54 }],
      studs: [{ kind: 'studs', dir: 'long', label: 'LONG mot köpvägg', entry: 45_870, sl: 45_700, tp1: 46_300, rr: 2.5 }],
    },
  });
  assert.equal(b.price, price);
  assert.equal(b.waiting.buy.price, price - 140);
  assert.equal(b.waiting.buy.owner, 'inst');
  assert.equal(b.waiting.sell.price, price + 320, 'dragen vägg räknas inte');
  assert.equal(b.waiting.sellTotalUsd, 6_000_000);
  assert.equal(b.waiting.buyBiggest, null, 'närmaste köpvägg är också störst');
  assert.equal(b.waiting.sellBiggest, null);
  assert.equal(b.evidence.waiting.label, 'VERIFIERAT');
  assert.equal(b.evidence.who.label, 'EXPERIMENTELLT');
  assert.equal(b.evidence.sizing.label, 'EXPERIMENTELLT');
  assert.ok(['svag', 'måttlig', 'stark'].includes(b.bias.certainty));
  assert.ok(b.bias.short.length <= 45);
  for (const o of b.plan.orders) {
    assert.equal(o.reach.samples, 288);
    assert.ok(o.reach.pct === null || Number.isInteger(o.reach.pct));
  }
  if (b.trade) assert.match(b.trade.label, /^(LIMITORDER )?(KÖP|SÄLJ) /);
  const bad = visibleStrings(b).find((s) => FORBIDDEN.test(s));
  assert.equal(bad, undefined, `engelskt ord i: ${bad}`);
});

test('buildBrief: watch-texten och checklistan är på svenska', () => {
  const price = 46_000;
  const b = buildBrief({
    price,
    candles: waveCandles(160, price),
    walls: [wall('ask', 46_800, 4_000_000), wall('bid', price - 140, 5_000_000)],
    market: { atrPct: 0.2 },
    candidates: {
      targets: [{ kind: 'mot-mål', dir: 'short', label: 'SHORT mot säljvägg 46 800', entry: 46_800, sl: 46_950, tp1: 46_600, tp2: 46_550, rr: 2.0 }],
    },
  });
  if (b.watch) assert.match(b.watch.text, /– SÄLJ där om priset stiger dit\.$/);
  const strings = visibleStrings(b);
  assert.equal(strings.find((s) => FORBIDDEN.test(s)), undefined);
});

/* ------------------------------------------------------------------ */
/* Lägen och storleksklasser                                           */
/* ------------------------------------------------------------------ */

function modeInput(extra = {}) {
  const price = 46_000;
  return {
    price,
    candles: waveCandles(300, price, 1.5),
    walls: [
      wall('bid', price - 140, 5_000_000),
      wall('ask', price + 320, 6_000_000),
      wall('ask', price * 1.04, 12_000_000),
      wall('bid', price * 0.965, 11_000_000),
    ],
    market: { atrPct: 0.2 },
    tfSec: 300,
    ...extra,
  };
}

test('modeOf/MODE_PRESETS: swing och intradag, okänt faller tillbaka utan att kasta', () => {
  assert.equal(modeOf('swing'), MODE_PRESETS.swing);
  assert.equal(modeOf('intraday'), MODE_PRESETS.intraday);
  assert.equal(modeOf('xyz'), MODE_PRESETS.intraday);
  assert.equal(modeOf(undefined), MODE_PRESETS.intraday);
  assert.equal(modeOf(42), MODE_PRESETS.intraday);
  assert.equal(MODE_PRESETS.swing.label, 'Swing');
  assert.equal(MODE_PRESETS.intraday.label, 'Intradag');
  const b = buildBrief(modeInput({ mode: 'påhittat' }));
  assert.equal(b.mode.key, 'intraday');
});

test('buildBrief swing: band 5 %, mål-tak 4/7 %, 48 ljus, nästa 2 dygn', () => {
  const b = buildBrief(modeInput({ mode: 'swing' }));
  assert.deepEqual(
    { key: b.mode.key, label: b.mode.label, bandPct: b.mode.bandPct, tp1: b.mode.tp1MaxPct, tp2: b.mode.tp2MaxPct, bars: b.mode.horizonBars, min: b.mode.horizonMin, big: b.mode.bigUsd },
    { key: 'swing', label: 'Swing', bandPct: 5, tp1: 4, tp2: 7, bars: 48, min: 2880, big: 10_000_000 },
  );
  assert.equal(b.waiting.bandPct, 5);
  assert.equal(b.horizon.minutes, 2880);
  assert.equal(b.horizon.text, 'nästa 2 dygn');
  // Väggen 4 % över ligger utanför intradagsbandet men inom swing.
  assert.equal(b.waiting.bigSell.price, Math.round(46_000 * 1.04 * 10) / 10);
  assert.ok(b.plan.orders.length >= 1);
  for (const o of b.plan.orders) {
    assert.equal(o.reach.bars, 48);
    assert.equal(o.reach.samples, 300 - 48);
    assert.ok(Math.abs(o.tp1 - o.limit) / o.limit <= 0.04 + 1e-6);
    assert.ok(Math.abs(o.tp2 - o.limit) / o.limit <= 0.07 + 1e-6);
    assert.ok(o.rr >= 1.2);
    assert.match(o.validText, /^Gäller ~2 dygn, eller tills ett 5m-ljus stänger /);
  }
  assert.match(b.evidence.plan.text, /mål 1 inom 4 %/);
});

test('buildBrief intradag: oförändrat (1,5 %, 1,2/2,0 %, 12 ljus, nästa timme)', () => {
  const b = buildBrief(modeInput());
  assert.equal(b.mode.key, 'intraday');
  assert.equal(b.mode.label, 'Intradag');
  assert.equal(b.waiting.bandPct, 1.5);
  assert.equal(b.mode.tp1MaxPct, 1.2);
  assert.equal(b.mode.tp2MaxPct, 2.0);
  assert.equal(b.horizon.minutes, 60);
  assert.equal(b.horizon.text, 'nästa timme');
  for (const o of b.plan.orders) {
    assert.equal(o.reach.bars, 12);
    assert.match(o.validText, /^Gäller ~60 min, /);
  }
  assert.match(b.evidence.plan.text, /mål 1 inom 1,2 %/);
  // Scenarier och självtest påverkas inte av läget.
  const s = buildBrief(modeInput({ mode: 'swing' }));
  assert.deepEqual(s.scenarios, b.scenarios);
  assert.deepEqual(s.backtest, b.backtest);
  assert.deepEqual(s.who, b.who);
  assert.equal(s.bias.short, b.bias.short);
});

test('svTf: 1h och 4h i texterna', () => {
  const b1 = buildBrief(modeInput({ tfSec: 3600 }));
  for (const o of b1.plan.orders) assert.match(o.validText, /ett 1h-ljus stänger/);
  const b4 = buildBrief(modeInput({ tfSec: 14400 }));
  for (const o of b4.plan.orders) assert.match(o.validText, /ett 4h-ljus stänger/);
  assert.ok(b1.plan.orders.length && b4.plan.orders.length);
  assert.doesNotMatch(JSON.stringify(b1), /60m-ljus/);
});

test('orderTier: gränserna 10M och 2M', () => {
  assert.equal(BIG_USD, 10_000_000);
  assert.equal(MED_USD, 2_000_000);
  assert.deepEqual(orderTier(9_990_000), { key: 'medel', label: 'MEDEL', isBig: false });
  assert.deepEqual(orderTier(10_000_000), { key: 'stor', label: 'STOR', isBig: true });
  assert.deepEqual(orderTier(2_000_000), { key: 'medel', label: 'MEDEL', isBig: false });
  assert.deepEqual(orderTier(1_900_000), { key: 'liten', label: 'LITEN', isBig: false });
  assert.equal(orderTier(0).key, 'liten');
  assert.equal(orderTier(undefined).key, 'liten');
  assert.equal(orderTier(NaN).key, 'liten');
});

test('waitingOrders: bigSell/bigBuy = närmaste 10M+, tier på alla sidor, texten nämner 10M+', () => {
  const w = waitingOrders({
    price: 48_000,
    walls: [
      wall('ask', 48_100, 1_500_000),
      wall('ask', 48_500, 25_000_000), // större men längre bort
      wall('ask', 48_300, 12_400_000), // närmaste 10M+
      wall('bid', 47_900, 3_000_000),
      wall('ask', 48_200, 30_000_000, { status: 'dragen' }), // räknas inte
    ],
  });
  assert.equal(w.sell.price, 48_100);
  assert.equal(w.sell.tier.key, 'liten');
  assert.equal(w.sell.isBig, false);
  assert.equal(w.bigSell.price, 48_300);
  assert.equal(w.bigSell.isBig, true);
  assert.equal(w.bigSell.tier.label, 'STOR');
  assert.equal(w.sellBiggest.price, 48_500);
  assert.equal(w.sellBiggest.tier.key, 'stor');
  assert.equal(w.buy.tier.key, 'medel');
  assert.equal(w.bigBuy, null);
  assert.equal(
    w.text,
    'Närmaste köpare väntar på 47 900 ($3,0M, medel). Närmaste säljare väntar på 48 100 ($1,5M, liten). Stor säljorder (10M+) på 48 300 ($12,4M).',
  );
  assert.ok(w.text.length <= 140);
});

test('waitingOrders: text ≤ 140 tecken även med 10M+ på båda sidor och sexsiffriga priser', () => {
  const w = waitingOrders({
    price: 104_000,
    walls: [
      wall('ask', 104_100.5, 1_500_000),
      wall('ask', 105_300.5, 12_400_000),
      wall('bid', 103_900.5, 3_000_000),
      wall('bid', 102_900.5, 11_000_000),
    ],
  });
  assert.match(w.text, /10M\+/);
  assert.ok(w.text.length <= 140, `${w.text.length}: ${w.text}`);
  // Närmaste är själv 10M+: ingen dubbel nämning, ingen "Ingen order över 10M".
  const self = waitingOrders({ price: 100, walls: [wall('ask', 100.5, 15_000_000)] });
  assert.equal(self.bigSell.price, 100.5);
  assert.match(self.text, /\$15,0M, stor/);
  assert.doesNotMatch(self.text, /Ingen order över 10M/);
});

test('orderPlan: liten nivå flyttas till stor vägg bakom (snappedToBig)', () => {
  const price = 46_000;
  const small = wall('bid', price - 100, 800_000); // liten, 0,22 % under
  const big = wall('bid', price - 250, 15_000_000); // stor, 0,33 % från den lilla
  const plan = orderPlan({ price, walls: [small, big], atrPct: 0.15 });
  const o = plan.orders.find((x) => x.dir === 'long');
  assert.ok(o);
  assert.equal(o.snappedToBig, true);
  assert.equal(o.level, price - 250);
  assert.equal(o.limit, Math.round((price - 250) * 1.0002 * 10) / 10);
  assert.equal(o.wallUsd, 15_000_000);
  assert.equal(o.tier.key, 'stor');
  assert.equal(o.isBig, true);
  assert.ok(o.sl < o.limit && o.tp1 > o.limit);
  assert.match(o.why, /flyttad från mindre nivå 45 900/);
  // Ingen dubblett: den stora väggens egen order har samma limit.
  assert.equal(plan.orders.filter((x) => x.limit === o.limit).length, 1);
});

test('orderPlan: ingen flytt när den stora väggen ligger närmare priset eller längre än 0,6 %', () => {
  const price = 46_000;
  const closerBig = orderPlan({
    price,
    walls: [wall('bid', price - 300, 800_000), wall('bid', price - 100, 15_000_000)],
    atrPct: 0.15,
  });
  const small1 = closerBig.orders.find((x) => x.level === price - 300);
  assert.ok(small1, 'den lilla nivån ska finnas kvar');
  assert.equal(small1.snappedToBig, false);
  assert.equal(small1.tier.key, 'liten');
  const farBig = orderPlan({
    price,
    walls: [wall('bid', price - 100, 800_000), wall('bid', price - 500, 15_000_000)],
    atrPct: 0.15,
  });
  const small2 = farBig.orders.find((x) => x.level === price - 100);
  assert.ok(small2);
  assert.equal(small2.snappedToBig, false);
  // Medelstor nivå (≥ 2M) flyttas aldrig.
  const med = orderPlan({
    price,
    walls: [wall('bid', price - 100, 2_500_000), wall('bid', price - 250, 15_000_000)],
    atrPct: 0.15,
  });
  const m = med.orders.find((x) => x.level === price - 100);
  assert.ok(m);
  assert.equal(m.snappedToBig, false);
  assert.equal(m.tier.key, 'medel');
});

test('buildBrief: neutral Brief har läge och nya storleksfält som null', () => {
  const b = buildBrief({ mode: 'swing' });
  assert.equal(b.mode.key, 'swing');
  assert.equal(b.mode.label, 'Swing');
  assert.equal(b.waiting.bandPct, 5);
  assert.equal(b.waiting.bigSell, null);
  assert.equal(b.waiting.bigBuy, null);
  assert.equal(b.horizon.text, 'nästa 2 dygn');
  assert.equal(b.plan.idle, null);
  const i = buildBrief({});
  assert.equal(i.mode.key, 'intraday');
  assert.equal(i.waiting.bigSell, null);
  assert.equal(i.waiting.bigBuy, null);
});

test('läges- och storlekstexter innehåller inga förbjudna engelska ord', () => {
  for (const mode of ['intraday', 'swing']) {
    const b = buildBrief(modeInput({ mode }));
    const bad = visibleStrings(b).find((x) => FORBIDDEN.test(x));
    assert.equal(bad, undefined, `${mode}: ${bad}`);
  }
});

test('swing på 1h-ljus: prognos och scenarier nämner inte "1 h" eller "timme"', () => {
  const price = 46_000;
  const cs = waveCandles(300, price, 1.5).map((c, i) => ({ ...c, time: 1_700_000_000 + i * 3600 }));
  const b = buildBrief(modeInput({ mode: 'swing', tfSec: 3600, candles: cs }));
  assert.equal(b.forecast.horizonMin, 720);
  const texts = [b.forecast.headline, ...b.scenarios.map((x) => x.label), b.horizon.text];
  for (const t of texts) {
    assert.doesNotMatch(t, /(^|[^\d])1 h\b|timme\b|nästa timme/, t);
  }
  assert.match(b.forecast.headline, /~12 timmar|nästa 12 timmar/);
  assert.equal(b.horizon.text, 'nästa 2 dygn');
  // Intradag på 5m oförändrat.
  const i = buildBrief(modeInput());
  assert.match(i.forecast.headline, /~1 h$|nästa timme$/);
});

/* ------------------------------------------------------------------ */
/* orderTicket                                                         */
/* ------------------------------------------------------------------ */

const NOW = '2026-12-07T09:57:00.000Z';
const svOne = (v) => {
  const [i, f] = (Math.round(v * 10) / 10).toFixed(1).split('.');
  return `${i.replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0')},${f}`;
};
const norm = (t) => t.replace(/[\u00a0\u202f]/g, ' ');

test('orderTicket: entry/mål/stopp/rr i texten är exakt panelens tal', () => {
  const b = buildBrief(modeInput());
  assert.ok(b.plan.orders.length >= 1);
  b.plan.orders.forEach((o, i) => {
    const t = orderTicket(b, i, { now: NOW });
    assert.equal(t.ok, true);
    assert.equal(t.entry, o.limit);
    assert.equal(t.tp1, o.tp1);
    assert.equal(t.stop, o.sl);
    assert.equal(t.rr, o.rr);
    assert.equal(t.side, o.dir);
    assert.equal(t.sideWord, o.dir === 'long' ? 'KÖP' : 'SÄLJ');
    assert.equal(t.prob, o.reach.pct);
    assert.equal(t.samples, o.reach.samples);
    assert.equal(t.validMin, b.mode.horizonMin);
    const txt = norm(t.text);
    assert.ok(txt.includes(`limitpris ${norm(svOne(o.limit))}`), txt);
    assert.ok(txt.includes(`Ta vinst: ${norm(svOne(o.tp1))}`), txt);
    assert.ok(txt.includes(`Stopp: ${norm(svOne(o.sl))}`), txt);
    assert.ok(txt.includes(`Risk/vinstdel: ${o.rr.toFixed(1).replace('.', ',')}:1`), txt);
    assert.deepEqual(Object.keys(t.json).slice(0, 4), ['kind', 'at', 'symbol', 'mode']);
    assert.equal(t.json.kind, 'liqmonitor.order.v1');
    assert.equal(t.json.entry, o.limit);
  });
});

test('orderTicket: radordning och tp2-raden försvinner utan tp2', () => {
  const b = buildBrief(modeInput());
  const t = orderTicket(b, 0, { now: NOW });
  const heads = t.text.split('\n').map((l) => l.split(/[:·]/)[0].trim());
  const want = ['ORDERUNDERLAG', 'Läge', 'Sida', 'Ta vinst', 'Ta vinst 2', 'Stopp', 'Risk/vinstdel'];
  assert.deepEqual(heads.slice(0, want.length), want);
  assert.match(t.text, /Ordern läggs av boten eller dig\. Appen skickar bara underlaget\.$/);
  const b2 = structuredClone(b);
  b2.plan.orders[0].tp2 = null;
  b2.plan.orders[0].rr = undefined;
  const t2 = orderTicket(b2, 0, { now: NOW });
  assert.equal(t2.ok, true);
  assert.doesNotMatch(t2.text, /Ta vinst 2/);
  assert.doesNotMatch(t2.text, /Risk\/vinstdel/);
  assert.equal(t2.tp2, null);
  assert.equal(t2.json.tp2, null);
  assert.equal(t2.json.rr, null);
});

test('orderTicket: ok:false med svensk orsak vid idx utanför planen eller ingen plan', () => {
  const b = buildBrief(modeInput());
  for (const idx of [-1, b.plan.orders.length, 1.5, undefined]) {
    const t = orderTicket(b, idx, { now: NOW });
    assert.equal(t.ok, false);
    assert.match(t.reason, /finns inte i planen/);
  }
  const n = orderTicket(buildBrief({}), 0, { now: NOW });
  assert.equal(n.ok, false);
  assert.match(n.reason, /Ingen orderplan/);
  assert.equal(orderTicket(null, 0).ok, false);
});

test('orderTicket: svensk text utan engelska, NaN, undefined eller $0, högst ~500 tecken', () => {
  for (const mode of ['intraday', 'swing']) {
    const b = buildBrief(modeInput({ mode, tfSec: mode === 'swing' ? 3600 : 300 }));
    b.plan.orders.forEach((o, i) => {
      const t = orderTicket(b, i, { now: NOW });
      const body = t.text.replace('BTC-USDT-SWAP', '');
      assert.doesNotMatch(body, FORBIDDEN, t.text);
      assert.doesNotMatch(t.text, /NaN|undefined|null|\$0\b|Infinity/, t.text);
      assert.ok(t.text.length <= 520, `${t.text.length}`);
      assert.match(t.text, /\d,\d/);
    });
  }
  // Order utan vägg (likvidationszon): ingen "Vägg: $0".
  const b = buildBrief(modeInput());
  const c = structuredClone(b);
  c.plan.orders[0].wallUsd = 0;
  const t = orderTicket(c, 0, { now: NOW });
  assert.doesNotMatch(t.text, /Vägg/);
  assert.equal(t.wallUsd, null);
  assert.equal(t.tier, null);
});

test('orderTicket: at och klocka följer opts.now (deterministiskt)', () => {
  const b = buildBrief(modeInput());
  const a = orderTicket(b, 0, { now: NOW });
  const a2 = orderTicket(b, 0, { now: NOW });
  assert.equal(a.at, NOW);
  assert.equal(a.json.at, NOW);
  assert.equal(a.text, a2.text);
  assert.deepEqual(a.json, a2.json);
  assert.match(a.text, /Klocka: 2026-12-07 10:57/);
  assert.equal(orderTicket(b, 0, { now: 'inte ett datum' }).ok, false);
});

test('orderTicket: swing-brief ger "Swing (1h)" och giltig ~2 dygn', () => {
  const b = buildBrief(modeInput({ mode: 'swing', tfSec: 3600 }));
  assert.ok(b.plan.orders.length >= 1);
  const t = orderTicket(b, 0, { now: NOW });
  assert.match(t.text, /^Läge: Swing \(1h\), giltig ~2 dygn$/m);
  assert.deepEqual(t.mode, { key: 'swing', label: 'Swing', tf: '1h' });
  const i = orderTicket(buildBrief(modeInput()), 0, { now: NOW });
  assert.match(i.text, /^Läge: Intradag \(5m\), giltig ~60 min$/m);
});
