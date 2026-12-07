/**
 * test/brief.test.mjs — enhetstester för beslutslagret (SPEC 2, del A).
 *
 *   node --test test/brief.test.mjs
 *
 * Inga nätanrop: alla fixtures är syntetiska.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  bookStats,
  createFlowTracker,
  confluence,
  forecast,
  ladder,
  orderPlan,
  participants,
  sizingEvent,
  backtestNearest,
  buildBrief,
} from '../js/analytics.js';

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

function level(price, usd) {
  return { price, usd, byEx: { okx: usd } };
}

/** Syntetiska candles; sista close flyttas till `lastPrice`. */
function makeCandles(n, { stepPct = 0.05, wobblePct = 0.35, lastPrice = 46_000, t0 = 1_700_000_000 } = {}) {
  const raw = [];
  let px = 40_000;
  for (let i = 0; i < n; i++) {
    const open = px;
    const close = px * (1 + stepPct / 100 + (Math.sin(i / 2.7) * wobblePct) / 100);
    const high = Math.max(open, close) * 1.0015;
    const low = Math.min(open, close) * 0.9985;
    raw.push({ time: t0 + i * 300, open, high, low, close, volume: 80 + (i % 9) * 12 });
    px = close;
  }
  const k = lastPrice / raw[raw.length - 1].close;
  return raw.map((c) => ({
    time: c.time,
    open: c.open * k,
    high: c.high * k,
    low: c.low * k,
    close: c.close * k,
    volume: c.volume,
  }));
}

function makeBook(mid = 46_000) {
  const bids = [];
  const asks = [];
  for (let i = 1; i <= 30; i++) {
    bids.push(level(mid - i * 8, 120_000 + (i % 4) * 30_000));
    asks.push(level(mid + i * 8, 110_000 + (i % 3) * 25_000));
  }
  bids.push(level(mid - 140, 5_000_000)); // köpvägg 0,30 % under
  asks.push(level(mid + 320, 2_000_000)); // säljvägg 0,70 % över
  bids.sort((a, b) => b.price - a.price);
  asks.sort((a, b) => a.price - b.price);
  return { ts: Date.now(), mid, bids, asks };
}

function makeWalls(price = 46_000) {
  return [
    { id: 1, side: 'bid', price: price - 140, usd: 5_000_000, mult: 20, topEx: 'okx', distPct: -0.3, status: 'aktiv', ageSec: 30, peakUsd: 5e6, firstSeen: 0 },
    { id: 2, side: 'ask', price: price + 320, usd: 6_000_000, mult: 22, topEx: 'bybit', distPct: 0.7, status: 'aktiv', ageSec: 45, peakUsd: 6e6, firstSeen: 0 },
    { id: 3, side: 'ask', price: price + 180, usd: 400_000, mult: 3, topEx: 'okx', distPct: 0.39, status: 'dragen', ageSec: 5, peakUsd: 2e6, firstSeen: 0 },
  ];
}

function makeLiq(price = 46_000) {
  return {
    above: [
      { price: price + 300, usd: 3_000_000, side: 'short' },
      { price: price + 600, usd: 1_500_000, side: 'short' },
    ],
    below: [
      { price: price - 250, usd: 6_000_000, side: 'long' },
      { price: price - 400, usd: 2_500_000, side: 'long' },
      { price: price - 700, usd: 1_200_000, side: 'long' },
    ],
    maxUsd: 6_000_000,
  };
}

function makeProfile(price = 46_000) {
  const bins = [];
  for (let i = 0; i < 20; i++) bins.push({ price: price - 1000 + i * 100, vol: 30 + Math.abs(10 - i) * 4 });
  return { bins, poc: price - 100, vah: price + 200, val: price - 600 };
}

/** Bearish paket: allt pekar ner, med en short-kandidat mot köpväggen. */
function bearishInput(overrides = {}) {
  const price = 46_000;
  return {
    price,
    candles: makeCandles(160, { stepPct: -0.06, wobblePct: 0.3, lastPrice: price }),
    liq: makeLiq(price),
    walls: makeWalls(price),
    wf: { up: { price: price + 300, usd: 3_000_000, kind: 'likvidation', side: 'short', distPct: 0.65 }, down: { price: price - 250, usd: 6_000_000, kind: 'likvidation', side: 'long', distPct: 0.54 }, upScore: 30, downScore: 70 },
    market: { trend: 'BEARISH', oiChange1hPct: 1.2, oiChange24hPct: null, atrPct: 0.25 },
    flow: { buyUsd: 400_000, sellUsd: 2_600_000, netUsd: -2_200_000, netRatio: -0.73, count: 9 },
    bookStats: { bandPct: 0.5, bidUsd: 2_600_000, askUsd: 4_400_000, imbalance: -0.257 },
    profile: makeProfile(price),
    tfSec: 300,
    candidates: {
      targets: [
        { kind: 'mot-mål', dir: 'short', label: 'SHORT mot köpvägg 45 860', entry: 46_000, sl: 46_050, tp1: 45_923, tp2: 45_890, rr: 1.54, reason: 'test' },
        { kind: 'mot-mål', dir: 'short', label: 'SHORT mot köpvägg 45 800', entry: 46_000, sl: 46_120, tp1: 45_880, tp2: 45_850, rr: 1.0, reason: 'test' },
        { kind: 'mot-mål', dir: 'long', label: 'LONG mot säljvägg 46 320', entry: 46_000, sl: 45_900, tp1: 46_300, tp2: 46_310, rr: 3.0, reason: 'test' },
      ],
      studs: [],
    },
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* bookStats                                                           */
/* ------------------------------------------------------------------ */

test('bookStats: summerar band, obalans och tål tom bok', () => {
  const mid = 100;
  const book = {
    mid,
    bids: [level(99.8, 1_000), level(99.6, 9_000), level(98.0, 50_000)], // 98.0 utanför ±0,5 %
    asks: [level(100.2, 2_000), level(100.4, 6_000)],
  };
  const s = bookStats(book, 0.5);
  assert.equal(s.bandPct, 0.5);
  assert.equal(s.bidUsd, 10_000);
  assert.equal(s.askUsd, 8_000);
  assert.ok(Math.abs(s.imbalance - 2_000 / 18_000) < 1e-12);

  const empty = bookStats(null);
  assert.deepEqual(empty, { bandPct: 0.5, bidUsd: 0, askUsd: 0, imbalance: 0 });

  assert.equal(bookStats({ bids: [], asks: [] }).imbalance, 0);
});

test('bookStats: bredare band tar med fler nivåer', () => {
  const book = { mid: 100, bids: [level(99.8, 1_000), level(98.0, 50_000)], asks: [] };
  assert.equal(bookStats(book, 0.5).bidUsd, 1_000);
  assert.equal(bookStats(book, 3).bidUsd, 51_000);
});

/* ------------------------------------------------------------------ */
/* createFlowTracker                                                   */
/* ------------------------------------------------------------------ */

test('createFlowTracker: netto, ratio och tidsfönster', () => {
  const fl = createFlowTracker();
  const t0 = 1_700_000_000_000;
  fl.push({ ts: t0, ex: 'okx', side: 'buy', price: 46_000, usd: 300_000 });
  fl.push({ ts: t0 + 60_000, ex: 'okx', side: 'sell', price: 46_000, usd: 500_000 });
  fl.push({ ts: t0 + 120_000, ex: 'bybit', side: 'buy', price: 46_000, usd: 700_000 });

  const s = fl.stats(900_000);
  assert.equal(s.count, 3);
  assert.equal(s.buyUsd, 1_000_000);
  assert.equal(s.sellUsd, 500_000);
  assert.equal(s.netUsd, 500_000);
  assert.equal(s.netRatio, 500_000 / 1_500_000);

  // Kort fönster: bara den sista traden (ankrat i senaste ts).
  const short = fl.stats(90_000);
  assert.equal(short.count, 2); // t0+60s och t0+120s ligger inom 90 s från ankaret
  assert.equal(short.buyUsd, 700_000);
  assert.equal(short.sellUsd, 500_000);

  // Skräp ignoreras, tom tracker ger nollor.
  fl.push({ side: 'buy', usd: -5 });
  fl.push(null);
  const empty = createFlowTracker().stats();
  assert.deepEqual(empty, { buyUsd: 0, sellUsd: 0, netUsd: 0, netRatio: 0, count: 0 });
});

/* ------------------------------------------------------------------ */
/* confluence                                                          */
/* ------------------------------------------------------------------ */

test('confluence: fem chips i fast ordning, allt tomt -> 0/Delad', () => {
  const c = confluence({});
  assert.equal(c.chips.length, 5);
  assert.deepEqual(c.chips.map((x) => x.key), ['trend', 'book', 'flow', 'walls', 'liq']);
  assert.deepEqual(c.chips.map((x) => x.label), ['Trend', 'Orderbok', 'Valflöde', 'Väggar', 'Likvidation']);
  assert.deepEqual(c.chips.map((x) => x.weight), [1, 1, 1, 0.8, 0.8]);
  assert.ok(c.chips.every((x) => x.dir === 'flat'));
  assert.equal(c.score, 0);
  assert.equal(c.label, 'Delad');
});

test('confluence: alla signaler upp ger score 100 och label Upp', () => {
  const price = 46_000;
  const inp = {
    price,
    candles: makeCandles(160, { stepPct: 0.08, wobblePct: 0.3, lastPrice: price }),
    bookStats: { bandPct: 0.5, bidUsd: 6_000_000, askUsd: 2_000_000, imbalance: 0.5 },
    flow: { buyUsd: 2_000_000, sellUsd: 500_000, netUsd: 1_500_000, netRatio: 0.6, count: 7 },
    walls: [
      { side: 'bid', price: price - 100, usd: 6_000_000, status: 'aktiv', topEx: 'okx' },
      { side: 'ask', price: price + 100, usd: 1_000_000, status: 'aktiv', topEx: 'okx' },
    ],
    liq: { above: [{ price: price + 200, usd: 4_000_000, side: 'short' }], below: [{ price: price - 200, usd: 1_000_000, side: 'long' }] },
  };
  const c = confluence(inp);
  assert.deepEqual(c.chips.map((x) => x.dir), ['up', 'up', 'up', 'up', 'up']);
  assert.equal(c.score, 100);
  assert.equal(c.label, 'Upp');
  assert.ok(c.chips.every((x) => typeof x.detail === 'string' && x.detail.length > 0));
});

test('confluence: score följer viktad formel', () => {
  const price = 46_000;
  const inp = {
    price,
    candles: makeCandles(160, { stepPct: 0.08, wobblePct: 0.3, lastPrice: price }),
    bookStats: { bandPct: 0.5, bidUsd: 6_000_000, askUsd: 2_000_000, imbalance: 0.5 },
    flow: { buyUsd: 2_000_000, sellUsd: 500_000, netUsd: 1_500_000, netRatio: 0.6, count: 7 },
    walls: [
      { side: 'bid', price: price - 100, usd: 6_000_000, status: 'aktiv' },
      { side: 'ask', price: price + 100, usd: 1_000_000, status: 'aktiv' },
    ],
    liq: { above: [{ price: price + 200, usd: 1_000_000, side: 'short' }], below: [{ price: price - 200, usd: 4_000_000, side: 'long' }] },
  };
  const c = confluence(inp);
  // 4 upp (1+1+1+0.8) och 1 ner (0.8): (3.8-0.8)/4.6 = 65.2 -> 65
  assert.equal(c.score, 65);
  assert.equal(c.label, 'Upp');
});

test('confluence: för få whaletrades ger flat flödeschip', () => {
  const c = confluence({ flow: { netRatio: 0.9, netUsd: 900_000, count: 2 } });
  assert.equal(c.chips.find((x) => x.key === 'flow').dir, 'flat');
});

/* ------------------------------------------------------------------ */
/* forecast                                                            */
/* ------------------------------------------------------------------ */

test('forecast: sannolikheter summerar till 100 och primary är störst', () => {
  const price = 46_000;
  const fc = forecast({
    price,
    candles: makeCandles(160, { stepPct: -0.06, wobblePct: 0.3, lastPrice: price }),
    walls: makeWalls(price),
    liq: makeLiq(price),
    profile: makeProfile(price),
    market: { atrPct: 0.25 },
    bookStats: { bandPct: 0.5, bidUsd: 2_600_000, askUsd: 4_400_000, imbalance: -0.257 },
    flow: { buyUsd: 400_000, sellUsd: 2_600_000, netUsd: -2_200_000, netRatio: -0.73, count: 9 },
    tfSec: 300,
  });
  const sum = Math.round(fc.pUp * 100) + Math.round(fc.pDown * 100) + Math.round(fc.pChop * 100);
  assert.equal(sum, 100);
  assert.ok(fc.pUp >= 0 && fc.pUp <= 1);
  assert.ok(fc.pDown >= 0 && fc.pDown <= 1);
  assert.ok(fc.pChop >= 0 && fc.pChop <= 1);

  const vals = { up: fc.pUp, down: fc.pDown, chop: fc.pChop };
  assert.equal(fc.primary, Object.keys(vals).sort((a, b) => vals[b] - vals[a])[0]);

  assert.ok(fc.up && fc.up.price > price && fc.up.distPct > 0);
  assert.ok(fc.down && fc.down.price < price && fc.down.distPct > 0);
  assert.equal(fc.horizonMin, 60);
  assert.match(fc.headline, /chans/);
  assert.match(fc.headline, /\d/);
});

test('forecast: utan ATR blir pChop 0,35 och inga nivåer tål tomt', () => {
  const price = 46_000;
  const fc = forecast({ price, walls: makeWalls(price), liq: makeLiq(price), market: null });
  assert.ok(Math.abs(fc.pChop - 0.35) < 0.011); // avrundat till heltal
  assert.equal(fc.expectedMovePct, 0);

  const empty = forecast({});
  assert.equal(empty.up, null);
  assert.equal(empty.down, null);
  assert.equal(empty.pUp, 0.5);
  assert.equal(empty.pDown, 0.5);
  assert.equal(typeof empty.headline, 'string');
});

test('forecast: dragna väggar väger mindre än aktiva', () => {
  const price = 46_000;
  const base = { price, market: { atrPct: 0.3 }, tfSec: 300 };
  const ask = { side: 'ask', price: price + 90, usd: 1_000_000, status: 'aktiv' };
  const active = forecast({
    ...base,
    walls: [{ side: 'bid', price: price - 50, usd: 4_000_000, status: 'aktiv' }, ask],
  });
  const dragged = forecast({
    ...base,
    walls: [{ side: 'bid', price: price - 50, usd: 4_000_000, status: 'dragen' }, ask],
  });
  assert.ok(active.pDown > dragged.pDown, `${active.pDown} > ${dragged.pDown}`);
});

/* ------------------------------------------------------------------ */
/* ladder                                                              */
/* ------------------------------------------------------------------ */

test('ladder: närmast först, max 10 rader, styrka 0..1 och rätt sidor', () => {
  const price = 46_000;
  const lad = ladder({ price, walls: makeWalls(price), liq: makeLiq(price), profile: makeProfile(price), maxRows: 10 });
  assert.ok(lad.rows.length > 0 && lad.rows.length <= 10);

  for (let i = 1; i < lad.rows.length; i++) {
    assert.ok(Math.abs(lad.rows[i - 1].distPct) <= Math.abs(lad.rows[i].distPct), 'sorterad närmast först');
  }
  for (const r of lad.rows) {
    assert.equal(r.side, r.price >= price ? 'up' : 'down');
    assert.ok(r.distPct > 0 ? r.side === 'up' : r.side === 'down');
    assert.ok(r.strength >= 0 && r.strength <= 1);
    assert.ok(['Vägg', 'Likv.', 'POC'].includes(r.kind));
  }
  assert.equal(Math.max(...lad.rows.map((r) => r.strength)), 1);
  assert.ok(lad.nearestUp && lad.nearestUp.price > price);
  assert.ok(lad.nearestDown && lad.nearestDown.price < price);

  // Dragna väggar ska inte vara med.
  assert.ok(!lad.rows.some((r) => r.price === price + 180));
});

test('ladder: maxRows respekteras och tomt ger tomt', () => {
  const price = 46_000;
  const lad = ladder({ price, walls: makeWalls(price), liq: makeLiq(price), maxRows: 2 });
  assert.equal(lad.rows.length, 2);
  assert.deepEqual(ladder({}), { rows: [], nearestUp: null, nearestDown: null });
});

/* ------------------------------------------------------------------ */
/* backtestNearest                                                     */
/* ------------------------------------------------------------------ */

test('backtestNearest: rimliga tal, svensk not och under 200 ms', () => {
  const cs = makeCandles(300, { stepPct: 0.01, wobblePct: 0.8 });
  const t0 = performance.now();
  const bt = backtestNearest(cs);
  const ms = performance.now() - t0;

  assert.ok(ms < 200, `tog ${ms.toFixed(1)} ms`);
  assert.ok(bt.samples > 0 && bt.samples <= 48);
  assert.equal(bt.horizonBars, 12);
  assert.equal(bt.pivotSpan, 5);
  assert.ok(bt.hits >= 0 && bt.hits <= bt.samples);
  assert.ok(bt.hitRate >= 0 && bt.hitRate <= 1);
  assert.ok(bt.avgBars >= 0 && bt.avgBars <= 12);
  assert.match(bt.note, /^Närmaste nivå först: \d+ % rätt \(\d+ fall, 12 ljus horisont\)$/);
});

test('backtestNearest: för lite data, skräp och determinism', () => {
  const short = backtestNearest(makeCandles(40));
  assert.equal(short.samples, 0);
  assert.equal(short.hitRate, 0);
  assert.match(short.note, /För lite historik/);

  for (const junk of [null, undefined, [], 'nope', [null, {}], [{ time: 1, close: null }]]) {
    assert.doesNotThrow(() => backtestNearest(junk));
    const r = backtestNearest(junk);
    assert.equal(r.samples, 0);
    assert.ok(r.hitRate >= 0 && r.hitRate <= 1);
  }

  const cs = makeCandles(300, { stepPct: 0.01, wobblePct: 0.8 });
  assert.deepEqual(backtestNearest(cs), backtestNearest(cs));
});

/* ------------------------------------------------------------------ */
/* buildBrief – neutral                                                */
/* ------------------------------------------------------------------ */

test('buildBrief: neutral Brief när allt saknas', () => {
  const b = buildBrief({});
  assert.equal(b.bias.dir, 'neutral');
  assert.equal(b.bias.conviction, 0);
  assert.match(b.bias.headline, /NEUTRAL/);
  assert.deepEqual(b.scenarios.map((s) => [s.key, s.prob]), [['up', 33], ['down', 33], ['chop', 34]]);
  assert.equal(b.trade, null);
  assert.equal(b.noTrade, 'Data saknas ännu – väntar på orderbok och ljus.');
  assert.deepEqual(b.ladder, { rows: [], nearestUp: null, nearestDown: null });
  assert.equal(b.chips.length, 5);
  assert.equal(b.horizon.minutes, 60);
  assert.ok(b.confidence >= 1 && b.confidence <= 5);
  assert.ok(Array.isArray(b.notes) && b.notes.length <= 3);
  assert.equal(b.backtest.samples, 0);
});

test('buildBrief: neutral även när bara candles finns (inga nivåer)', () => {
  const b = buildBrief({ price: 46_000, candles: makeCandles(120, { lastPrice: 46_000 }), market: { atrPct: 0.3 } });
  assert.equal(b.bias.dir, 'neutral');
  assert.equal(b.trade, null);
  assert.equal(b.noTrade, 'Data saknas ännu – väntar på orderbok och ljus.');
  assert.deepEqual(b.scenarios.map((s) => s.prob), [33, 33, 34]);
});

test('buildBrief: tål null- och skräpfält överallt', () => {
  const b = buildBrief({
    price: null,
    candles: null,
    liq: { above: null, below: null },
    walls: [null, {}, { price: 'x' }],
    wf: null,
    market: null,
    flow: null,
    bookStats: null,
    profile: { poc: null },
    tfSec: null,
    candidates: { targets: [null, {}], studs: null },
  });
  assert.equal(b.bias.dir, 'neutral');
  assert.equal(b.trade, null);
  assert.equal(b.scenarios.length, 3);
});

/* ------------------------------------------------------------------ */
/* buildBrief – full                                                   */
/* ------------------------------------------------------------------ */

test('buildBrief: full Brief har rätt form och svenska tal', () => {
  const b = buildBrief(bearishInput());

  assert.ok(['upp', 'ner', 'neutral'].includes(b.bias.dir));
  assert.ok(b.bias.conviction >= 0 && b.bias.conviction <= 100);
  assert.match(b.bias.headline, /^Lutning: (UPP|NER|NEUTRAL) \d+ %$/);
  assert.equal(typeof b.bias.sentence, 'string');
  assert.ok(b.bias.sentence.length > 20);

  assert.equal(b.scenarios.length, 3);
  assert.deepEqual(b.scenarios.map((s) => [s.key, s.label]), [['up', 'Upp'], ['down', 'Ner'], ['chop', 'Sidledes']]);
  assert.equal(b.scenarios.reduce((s, x) => s + x.prob, 0), 100);
  assert.ok(b.scenarios.every((s) => Number.isInteger(s.prob) && s.prob >= 0 && s.prob <= 100));
  assert.ok(b.scenarios[0].target === null || b.scenarios[0].target > 46_000);
  assert.ok(b.scenarios[1].target === null || b.scenarios[1].target < 46_000);
  assert.ok(b.scenarios[1].target === null || b.scenarios[1].distPct < 0);
  assert.equal(b.scenarios[2].target, null);
  assert.equal(b.scenarios[2].distPct, 0);

  assert.ok(b.horizon.minutes > 0);
  assert.equal(typeof b.horizon.text, 'string');
  assert.ok(b.confidence >= 1 && b.confidence <= 5);

  assert.equal(b.chips.length, 5);
  assert.ok(b.chips.every((c) => ['up', 'down', 'flat'].includes(c.dir)));

  assert.ok(b.ladder.rows.length > 0);
  for (let i = 1; i < b.ladder.rows.length; i++) {
    assert.ok(Math.abs(b.ladder.rows[i - 1].distPct) <= Math.abs(b.ladder.rows[i].distPct));
  }

  assert.ok(b.backtest.hitRate >= 0 && b.backtest.hitRate <= 1);
  assert.ok(Array.isArray(b.notes) && b.notes.length >= 1 && b.notes.length <= 3);

  // Additivt fält som ui.js läser om det finns.
  assert.ok(b.forecast && /^(Upp till|Ner till|Sidledes)/.test(b.forecast.headline));
  assert.equal(b.forecast.horizonMin, 60);

  // Brief ska gå att serialisera utan NaN/Infinity (UI visar streck annars).
  assert.ok(!/NaN|Infinity/.test(JSON.stringify(b)));

  // Meningen ska räkna samma chips som pekar i lutningens riktning.
  const chipDir = b.bias.dir === 'upp' ? 'up' : b.bias.dir === 'ner' ? 'down' : null;
  if (chipDir) {
    const n = b.chips.filter((c) => c.dir === chipDir).length;
    assert.ok(
      n === 0 ? b.bias.sentence.includes('inga av 5') : b.bias.sentence.includes(`${n} av 5`),
      `meningen "${b.bias.sentence}" stämmer inte med ${n} chip(s)`,
    );
  }

  // Lutningen ska vara ner i detta bearish-paket, och då ska en short väljas.
  assert.equal(b.bias.dir, 'ner');
  assert.ok(b.trade, 'förväntade en trade');
  assert.equal(b.trade.dir, 'short');
  assert.equal(b.noTrade, null);
  assert.equal(b.watch, null, 'ingen bevakning när en trade finns');
});

test('buildBrief: trade har checklista med 5 rader, SL på rätt sida och före målet', () => {
  const b = buildBrief(bearishInput());
  const t = b.trade;
  assert.equal(t.checklist.length, 5);
  assert.ok(t.checklist.every((c) => typeof c.ok === 'boolean' && typeof c.text === 'string' && c.text.length > 5));

  // Short: SL över entry, TP under entry.
  assert.ok(t.sl > t.entry);
  assert.ok(t.tp1 < t.entry);
  assert.ok(t.tp2 <= t.tp1);
  assert.ok(t.rr > 0);
  assert.ok(['mot-mål', 'studs'].includes(t.kind));
  assert.equal(t.label, 'SÄLJ mot köpvägg 45 860');
  assert.equal(t.entryType, 'nu');
  assert.equal(t.entryDistPct, 0);
  assert.equal(t.entry, 46_000);
  assert.equal(t.tp1, 45_923);

  assert.equal(t.invalidation, 'Stäng om ett 5m-ljus stänger över 46 050.');

  // Högre poäng vinner: 1,54 × 1,15 × 1,2 slår 1,0.
  assert.ok(Math.abs(t.rr - 1.54) < 1e-9);

  // Checklistans innehåll.
  assert.equal(t.checklist[0].ok, true); // riktning matchar
  assert.equal(t.checklist[1].ok, true); // 77/46000 = 0,167 % >= 0,15 %
  assert.equal(t.checklist[2].ok, true); // målväggen är aktiv
  assert.equal(t.checklist[3].ok, true); // rr 1,54 >= 1,5
  assert.equal(t.checklist[4].ok, true); // ingen motvägg mellan

  // Alla strängar i svensk form (komma, inte punkt, som decimaltecken).
  const strings = [
    b.bias.headline,
    b.bias.sentence,
    t.why,
    t.invalidation,
    ...t.checklist.map((c) => c.text),
    ...b.scenarios.map((s) => s.label),
    ...b.chips.map((c) => c.detail),
    b.backtest.note,
    ...b.notes,
  ];
  for (const s of strings) {
    assert.ok(!/\d\.\d/.test(s), `punkt som decimaltecken i: ${s}`);
  }
  assert.match(t.why, /Köpvägg \$5,0M/);
  assert.match(t.why, /0,30 % bort/);
});

test('buildBrief: long-trade speglar SL och invalidering', () => {
  const price = 46_000;
  const b = buildBrief({
    price,
    candles: makeCandles(160, { stepPct: 0.07, wobblePct: 0.3, lastPrice: price }),
    liq: { above: [{ price: price + 250, usd: 6_000_000, side: 'short' }], below: [{ price: price - 400, usd: 2_000_000, side: 'long' }] },
    walls: [
      { side: 'bid', price: price - 900, usd: 5_000_000, status: 'aktiv', topEx: 'okx' },
      { side: 'ask', price: price + 200, usd: 6_000_000, status: 'aktiv', topEx: 'okx' },
    ],
    market: { atrPct: 0.3 },
    flow: { buyUsd: 2_000_000, sellUsd: 400_000, netUsd: 1_600_000, netRatio: 0.66, count: 8 },
    bookStats: { bandPct: 0.5, bidUsd: 5_000_000, askUsd: 2_000_000, imbalance: 0.43 },
    tfSec: 900,
    candidates: {
      targets: [{ kind: 'mot-mål', dir: 'long', label: 'LONG mot säljvägg 46 200', entry: 46_000, sl: 45_880, tp1: 46_180, tp2: 46_195, rr: 1.5 }],
    },
  });
  assert.equal(b.bias.dir, 'upp');
  assert.ok(b.trade);
  assert.equal(b.trade.dir, 'long');
  assert.ok(b.trade.sl < b.trade.entry);
  assert.ok(b.trade.tp1 > b.trade.entry);
  assert.equal(b.trade.invalidation, 'Stäng om ett 15m-ljus stänger under 45 880.');
});

test('buildBrief: noTrade förklarar när inget förslag matchar lutningen', () => {
  const input = bearishInput({
    candidates: {
      targets: [],
      studs: [{ kind: 'studs', dir: 'long', label: 'LONG', entry: 46_000, sl: 45_900, tp1: 46_200, tp2: 46_300, rr: 2.0 }],
    },
  });
  const b = buildBrief(input);
  assert.equal(b.trade, null);
  assert.match(b.noTrade, /lutar|riktning/i);
});

test('buildBrief: noTrade när kandidater saknas helt', () => {
  const b = buildBrief(bearishInput({ candidates: { targets: [], studs: [] } }));
  assert.equal(b.trade, null);
  assert.match(b.noTrade, /Inget läge/);
});

test('buildBrief: neutral lutning utan kandidater ger lugnt noTrade', () => {
  const price = 46_000;
  const b = buildBrief({
    price,
    candles: makeCandles(160, { stepPct: 0.0, wobblePct: 0.9, lastPrice: price }),
    liq: { above: [{ price: price + 300, usd: 3_000_000, side: 'short' }], below: [{ price: price - 300, usd: 3_000_000, side: 'long' }] },
    walls: [
      { side: 'bid', price: price - 120, usd: 2_000_000, status: 'aktiv' },
      { side: 'ask', price: price + 120, usd: 2_000_000, status: 'aktiv' },
    ],
    market: { atrPct: 0.3 },
    tfSec: 300,
  });
  assert.ok(['neutral', 'upp', 'ner'].includes(b.bias.dir));
  assert.equal(b.trade, null);
  assert.match(b.noTrade, /Inget läge/);
});

test('buildBrief: kandidatens label får decimalkomma', () => {
  const input = bearishInput();
  input.candidates.targets[0].label = 'SHORT mot köpvägg 45 860.5';
  const b = buildBrief(input);
  assert.equal(b.trade.label, 'SÄLJ mot köpvägg 45 860,5');
});

test('buildBrief: agerbar kandidat vinner över en långt borta med högre R:R', () => {
  const input = bearishInput({
    candidates: {
      targets: [
        { kind: 'mot-mål', dir: 'short', label: 'SHORT mot köpvägg 46 800', entry: 46_800, sl: 46_900, tp1: 46_600, tp2: 46_550, rr: 2.0 },
        { kind: 'mot-mål', dir: 'short', label: 'SHORT mot köpvägg 46 030', entry: 46_030, sl: 46_120, tp1: 45_900, tp2: 45_850, rr: 1.44 },
      ],
      studs: [],
    },
  });
  const b = buildBrief(input);
  assert.equal(b.bias.dir, 'ner');
  assert.ok(b.trade, 'förväntade en trade');
  // Utan avståndsvikt hade 2,0 × 1,15 × 1,2 slagit 1,44 × 1,15 × 1,2.
  assert.equal(b.trade.entry, 46_030);
  assert.equal(b.trade.entryType, 'nu');
  assert.ok(Math.abs(b.trade.entryDistPct - 0.07) < 0.01);
  assert.equal(b.trade.label, 'SÄLJ mot köpvägg 46 030');
});

test('buildBrief: kandidat längre bort än 1,2 % ger ingen trade utan bevakning', () => {
  const input = bearishInput({
    walls: [...makeWalls(46_000), { side: 'ask', price: 46_800, usd: 4_000_000, status: 'aktiv', topEx: 'okx' }],
    candidates: {
      targets: [{ kind: 'mot-mål', dir: 'short', label: 'SHORT mot säljvägg 46 800', entry: 46_800, sl: 46_950, tp1: 46_600, tp2: 46_550, rr: 2.0 }],
      studs: [],
    },
  });
  const b = buildBrief(input);
  assert.equal(b.trade, null, 'en limit 1,7 % bort ska inte rekommenderas');
  assert.match(b.noTrade, /^Inget läge nu: /);
  assert.match(b.noTrade, /närmaste mål i lutningens riktning ligger 0,30 % bort \(för lite för vinst mot risk\)/);
  assert.match(b.noTrade, /nästa vägg är 1,7 % bort\. Bevaka säljvägg 46 800 – SÄLJ där om priset stiger dit\.$/);

  assert.ok(b.watch, 'förväntade en bevakningskandidat');
  assert.equal(b.watch.dir, 'short');
  assert.equal(b.watch.price, 46_800);
  assert.match(b.watch.text, /^Bevaka säljvägg 46 800 – SÄLJ där om priset stiger dit\.$/);

  // Ingen punkt som decimaltecken i noTrade.
  assert.ok(!/\d\.\d/.test(b.noTrade), b.noTrade);
});

test('buildBrief: entryDistPct är negativt när entry ligger under priset', () => {
  const price = 46_000;
  const b = buildBrief({
    price,
    candles: makeCandles(160, { stepPct: 0.07, wobblePct: 0.3, lastPrice: price }),
    liq: { above: [{ price: price + 250, usd: 6_000_000, side: 'short' }], below: [{ price: price - 400, usd: 2_000_000, side: 'long' }] },
    walls: [
      { side: 'bid', price: price - 900, usd: 5_000_000, status: 'aktiv', topEx: 'okx' },
      { side: 'ask', price: price + 200, usd: 6_000_000, status: 'aktiv', topEx: 'okx' },
    ],
    market: { atrPct: 0.3 },
    bookStats: { bandPct: 0.5, bidUsd: 5_000_000, askUsd: 2_000_000, imbalance: 0.43 },
    tfSec: 900,
    candidates: {
      targets: [],
      studs: [{ kind: 'studs', dir: 'long', label: 'LONG mot köpvägg 45 600', entry: 45_600, sl: 45_450, tp1: 46_300, tp2: 46_400, rr: 4.7 }],
    },
  });
  assert.equal(b.bias.dir, 'upp');
  const t = b.trade;
  assert.ok(t, 'förväntade en limit-trade');
  assert.equal(t.entryType, 'limit');
  assert.ok(Math.abs(t.entryDistPct + 0.87) < 0.01, `entryDistPct ${t.entryDistPct}`);
  assert.match(t.why, /^Limitorder vid 45 600 \(0,87 % bort\) – priset måste komma dit först\./);
  assert.match(t.label, /^LIMITORDER KÖP/);
});

test('buildBrief: tier B vinner över tier C även när C har mycket högre R:R', () => {
  const input = bearishInput({
    candidates: {
      targets: [
        { kind: 'mot-mål', dir: 'short', label: 'SHORT mot köpvägg 46 360', entry: 46_360, sl: 46_480, tp1: 46_100, tp2: 46_050, rr: 2.0 },
        { kind: 'mot-mål', dir: 'short', label: 'SHORT mot köpvägg 46 750', entry: 46_750, sl: 46_850, tp1: 46_300, tp2: 46_200, rr: 9.0 },
      ],
      studs: [],
    },
  });
  const b = buildBrief(input);
  // Med mjuk multiplikator hade 9 × 0,7 = 6,3 slagit 2,0 × 1,0.
  assert.ok(b.trade, 'förväntade en trade');
  assert.equal(b.trade.entry, 46_360);
  assert.equal(b.trade.entryType, 'limit');
  assert.ok(Math.abs(b.trade.entryDistPct - 0.78) < 0.01);
  // Tier B ligger inom 1,2 %, så ingen extra limitrad.
  assert.equal(b.trade.checklist.length, 5);
});

test('buildBrief: meningen säger rakt ut när signalerna inte stöder lutningen', () => {
  const price = 46_000;
  const b = buildBrief({
    price,
    candles: makeCandles(160, { stepPct: 0.02, wobblePct: 0.3, lastPrice: price }),
    liq: { above: [], below: [] },
    walls: [
      { side: 'bid', price: price - 150, usd: 2_000_000, status: 'aktiv' },
      { side: 'ask', price: price + 140, usd: 3_000_000, status: 'aktiv' },
    ],
    market: { atrPct: 0.25 },
    tfSec: 300,
  });
  assert.equal(b.bias.dir, 'upp');
  const n = b.chips.filter((c) => c.dir === 'up').length;
  assert.ok(n < 3, `förväntade svagt stöd, fick ${n}`);
  assert.ok(
    b.bias.sentence.endsWith(`– men bara ${n} av 5 signaler pekar upp, så lutningen kommer från likviditeten och är svag.`),
    b.bias.sentence,
  );
  assert.match(b.bias.sentence, /^Närmaste köpvägg 45 850 lockar 0,33 % bort, säljväggen 46 140 håller /);
});

test('buildBrief: neutral mening redovisar hur signalerna delar sig', () => {
  const price = 46_000;
  const b = buildBrief({
    price,
    candles: makeCandles(160, { stepPct: 0.0, wobblePct: 0.2, lastPrice: price }),
    liq: { above: [{ price: price + 800, usd: 2_000_000, side: 'short' }], below: [{ price: price - 800, usd: 2_000_000, side: 'long' }] },
    walls: [
      { side: 'bid', price: price - 800, usd: 2_000_000, status: 'aktiv' },
      { side: 'ask', price: price + 800, usd: 2_000_000, status: 'aktiv' },
    ],
    market: { atrPct: 0.05 },
    tfSec: 300,
  });
  assert.equal(b.bias.dir, 'neutral');
  assert.equal(b.bias.headline, 'Lutning: NEUTRAL 74 %');
  assert.match(b.bias.sentence, /– signalerna delar sig \(\d av 5 pekar (upp|ner)\) – ingen tydlig lutning\.$/);
});

test('buildBrief: avstånd visas med två decimaler under 1 % och en över', () => {
  const price = 46_000;
  const b = buildBrief({
    price,
    candles: makeCandles(160, { stepPct: -0.06, wobblePct: 0.3, lastPrice: price }),
    liq: { above: [], below: [] },
    walls: [
      { side: 'bid', price: price - 70, usd: 6_000_000, status: 'aktiv' }, // 0,15 %
      { side: 'ask', price: price + 75, usd: 6_000_000, status: 'aktiv' }, // 0,16 %
    ],
    market: { atrPct: 0.25 },
    tfSec: 300,
    candidates: {
      targets: [],
      studs: [{ kind: 'studs', dir: 'short', label: 'SHORT mot säljvägg 46 300', entry: 46_300, sl: 46_450, tp1: 46_000, tp2: 45_900, rr: 2.0 }],
    },
  });
  assert.equal(b.bias.dir, 'ner');
  assert.match(b.bias.sentence, /lockar 0,15 % bort/);
  assert.ok(b.trade, 'förväntade en trade');
  assert.equal(b.trade.entryType, 'limit');
  assert.match(b.trade.why, /^Limitorder vid 46 300 \(0,65 % bort\)/);
  // Över 1 % visas en decimal i noTrade i stället.
  const far = buildBrief({
    price,
    candles: makeCandles(160, { stepPct: -0.06, wobblePct: 0.3, lastPrice: price }),
    liq: { above: [], below: [] },
    walls: [
      { side: 'bid', price: price - 70, usd: 6_000_000, status: 'aktiv' },
      { side: 'ask', price: price + 75, usd: 6_000_000, status: 'aktiv' },
    ],
    market: { atrPct: 0.25 },
    tfSec: 300,
    candidates: {
      targets: [],
      studs: [{ kind: 'studs', dir: 'short', label: 'SHORT mot säljvägg 46 780', entry: 46_780, sl: 46_950, tp1: 46_000, tp2: 45_900, rr: 4.6 }],
    },
  });
  assert.equal(far.trade, null);
  assert.match(far.noTrade, /1,7 % bort/);
});

test('buildBrief: deterministisk och utan sidoeffekter', () => {
  const a = buildBrief(bearishInput());
  const b = buildBrief(bearishInput());
  assert.deepEqual(a, b);
});

test('brief: scenarios target/distPct hänger ihop', () => {
  const b = buildBrief(bearishInput());
  const price = 46_000;
  for (const s of b.scenarios) {
    if (s.target == null) continue;
    const calc = ((s.target - price) / price) * 100;
    assert.ok(Math.abs(calc - s.distPct) < 0.01, `${s.key}: ${calc} vs ${s.distPct}`);
  }
});

/* ------------------------------------------------------------------ */
/* Modulgränser                                                        */
/* ------------------------------------------------------------------ */

test('analytics.js har inga DOM-, nät- eller lagringsanrop', () => {
  const src = readFileSync(new URL('../js/analytics.js', import.meta.url), 'utf8');
  for (const bad of ['document.', 'window.', 'localStorage', 'sessionStorage', 'indexedDB', 'fetch(', 'XMLHttpRequest', 'WebSocket', 'Date.now()']) {
    if (bad === 'Date.now()') continue; // tillåtet som fallback i trackers
    assert.ok(!src.includes(bad), `hittade "${bad}" i analytics.js`);
  }
});

/* ------------------------------------------------------------------ */
/* orderPlan – limitordrar i förväg                                    */
/* ------------------------------------------------------------------ */

test('orderPlan: long läggs under priset med SL bakom och TP framför', () => {
  const price = 46_000;
  const plan = orderPlan({ price, walls: makeWalls(price), liq: makeLiq(price), atrPct: 0.3 });
  assert.ok(plan.orders.length >= 1);
  const long = plan.orders.find((o) => o.dir === 'long');
  assert.ok(long, 'ska finnas en köporder under priset');
  assert.ok(long.limit < price, 'limit under priset');
  assert.ok(long.sl < long.limit, 'stopp under limit');
  assert.ok(long.tp1 > long.limit, 'TP över limit');
  assert.ok(long.rr >= 1, 'R:R minst 1');
  assert.ok(long.distPct < 0, 'negativt avstånd för köp under priset');
  assert.equal(long.status, long.absDist <= 0.25 ? 'nära' : 'väntar');
});

test('orderPlan: short läggs över priset', () => {
  const price = 46_000;
  const plan = orderPlan({ price, walls: makeWalls(price), liq: makeLiq(price), atrPct: 0.3 });
  const short = plan.orders.find((o) => o.dir === 'short');
  assert.ok(short, 'ska finnas en säljorder över priset');
  assert.ok(short.limit > price);
  assert.ok(short.sl > short.limit && short.tp1 < short.limit);
  assert.ok(short.distPct > 0);
});

test('orderPlan: sorterar på avstånd och respekterar maxOrders', () => {
  const price = 46_000;
  const plan = orderPlan({ price, walls: makeWalls(price), liq: makeLiq(price), maxOrders: 2, atrPct: 0.3 });
  assert.ok(plan.orders.length <= 2);
  for (let i = 1; i < plan.orders.length; i++) {
    assert.ok(plan.orders[i - 1].absDist <= plan.orders[i].absDist, 'närmast först');
  }
});

test('orderPlan: hög ATR ger brett stopp och rensar bort dålig R:R', () => {
  const price = 46_000;
  const low = orderPlan({ price, walls: makeWalls(price), liq: makeLiq(price), atrPct: 0.3 });
  const high = orderPlan({ price, walls: makeWalls(price), liq: makeLiq(price), atrPct: 2.5 });
  const lowLong = low.orders.find((o) => o.dir === 'long');
  assert.ok(lowLong, 'låg ATR ska ge minst en köporder');

  // 2,5 % ATR -> stopp på 2,25 %, alltså mer risk än nivåerna ger belöning.
  // Då ska planen hellre vara tom än visa en dålig trade.
  assert.equal(high.orders.filter((o) => o.dir === 'long').length, 0);
  assert.ok(high.orders.length <= low.orders.length);
});

test('orderPlan: dränerade väggar används inte som nivå', () => {
  const price = 46_000;
  const plan = orderPlan({ price, walls: makeWalls(price), liq: null, atrPct: 0.3 });
  assert.ok(!plan.orders.some((o) => o.level === price + 180), 'dragen vägg ska inte bli en order');
});

test('orderPlan: note beskriver närmaste order, tomt läge säger ifrån', () => {
  const price = 46_000;
  const plan = orderPlan({ price, walls: makeWalls(price), liq: makeLiq(price), atrPct: 0.3 });
  assert.match(plan.note, /limit/i);
  assert.equal(plan.count, plan.orders.length);
  assert.ok(plan.nearest);

  const empty = orderPlan({ price: NaN, walls: makeWalls(price) });
  assert.deepEqual(empty.orders, []);
  assert.match(empty.note, /orderplan|data/i);
});

test('buildBrief: plan följer med i svaret', () => {
  const price = 46_000;
  const b = buildBrief({
    price,
    candles: makeCandles(160),
    walls: makeWalls(price),
    liq: makeLiq(price),
    profile: makeProfile(price),
  });
  assert.ok(b.plan && Array.isArray(b.plan.orders));
  assert.ok(b.plan.orders.length >= 1, 'det ska finnas minst en limitorder');
  assert.ok(b.plan.note.length > 0);
});

test('orderPlan: markerar om ordern går med eller mot lutningen', () => {
  const price = 46_000;
  const up = orderPlan({ price, walls: makeWalls(price), liq: makeLiq(price), atrPct: 0.3, biasDir: 'upp' });
  const long = up.orders.find((o) => o.dir === 'long');
  const short = up.orders.find((o) => o.dir === 'short');
  assert.equal(long.withBias, true, 'köp under priset går med en uppåtlutning');
  if (short) assert.equal(short.withBias, false);

  const plain = orderPlan({ price, walls: makeWalls(price), liq: makeLiq(price), atrPct: 0.3 });
  assert.equal(plain.orders[0].withBias, null, 'utan lutning ska fältet vara null');
});

test('orderPlan: excludeEntry tar bort ordern som redan visas som Läget nu', () => {
  const price = 46_000;
  const base = orderPlan({ price, walls: makeWalls(price), liq: makeLiq(price), atrPct: 0.3 });
  const first = base.orders[0];
  const filtered = orderPlan({
    price,
    walls: makeWalls(price),
    liq: makeLiq(price),
    atrPct: 0.3,
    excludeEntry: first.limit,
  });
  assert.ok(!filtered.orders.some((o) => Math.abs(o.limit - first.limit) / price < 0.0015));
});

/* ------------------------------------------------------------------ */
/* participants – vem köper?                                           */
/* ------------------------------------------------------------------ */

function whoBook(price = 46_000) {
  return {
    mid: price,
    bids: [
      { price: price - 30, usd: 700_000 },   // val
      { price: price - 60, usd: 90_000 },
      { price: price - 90, usd: 40_000 },
      { price: price - 120, usd: 320_000 },  // gammal -> inst via walls
    ],
    asks: [
      { price: price + 25, usd: 80_000 },
      { price: price + 55, usd: 60_000 },
      { price: price + 85, usd: 550_000 },   // val, säljsida
    ],
  };
}

test('participants: delar upp boken i institutioner, valar och retail', () => {
  const price = 46_000;
  const walls = [{ side: 'bid', price: price - 120, usd: 320_000, ageSec: 240, status: 'aktiv' }];
  const p = participants({ price, book: whoBook(price), walls });

  const byKey = Object.fromEntries(p.rows.map((r) => [r.key, r]));
  assert.equal(byKey.inst.buy, 320_000, 'gammal stororder räknas som institution');
  assert.equal(byKey.val.buy, 700_000);
  assert.equal(byKey.val.sell, 550_000);
  assert.equal(byKey.retail.count, 4, 'fyra små ordrar');
  assert.ok(byKey.retail.buy > 0 && byKey.retail.sell > 0);
});

test('participants: dränerad vägg räknas inte alls', () => {
  const price = 46_000;
  const walls = [{ side: 'bid', price: price - 120, usd: 320_000, ageSec: 240, status: 'dragen' }];
  const p = participants({ price, book: whoBook(price), walls });
  const total = p.rows.reduce((s, r) => s + r.buy + r.sell, 0);
  // 320k-ordern på den dränerade väggen ska vara borta ur summan.
  assert.equal(total, 700_000 + 90_000 + 40_000 + 80_000 + 60_000 + 550_000);
  assert.equal(p.rows.find((r) => r.key === 'inst').buy, 0);
});

test('participants: dom och positionsguide följer de stora aktörerna', () => {
  const price = 46_000;
  const book = { mid: price, bids: [{ price: price - 20, usd: 900_000 }], asks: [{ price: price + 20, usd: 100_000 }] };
  const p = participants({
    price,
    book,
    flow: { netRatio: 0.5, count: 60 },
    biasDir: 'upp',
    pUp: 0.62,
    pDown: 0.3,
  });
  assert.equal(p.verdict.dir, 'upp');
  assert.match(p.verdict.text, /köper/i);
  assert.equal(p.sizing.action, 'dubbla');
  assert.ok(p.sizing.upN >= 3);
});

test('participants: motstridiga delar ger behåll', () => {
  const price = 46_000;
  const book = { mid: price, bids: [{ price: price - 20, usd: 400_000 }], asks: [{ price: price + 20, usd: 400_000 }] };
  const p = participants({ price, book, flow: { netRatio: 0, count: 60 }, biasDir: 'neutral', pUp: 0.5, pDown: 0.5 });
  assert.equal(p.sizing.action, 'behåll');
});

test('participants: utan bok blir svaret tomt men giltigt', () => {
  const p = participants({});
  assert.equal(p.rows.length, 3);
  assert.equal(p.sizing.action, 'behåll');
  assert.ok(p.note.includes('ESTIMAT'));
});

test('buildBrief: who följer med', () => {
  const price = 46_000;
  const b = buildBrief({
    price,
    candles: makeCandles(160),
    walls: makeWalls(price),
    liq: makeLiq(price),
    profile: makeProfile(price),
    book: whoBook(price),
  });
  assert.ok(b.who && Array.isArray(b.who.rows) && b.who.rows.length === 3);
  assert.ok(['dubbla', 'behåll', 'halvera'].includes(b.who.sizing.action));
});

test('orderPlan: märker nivån med val eller institution', () => {
  const price = 46_000;
  const walls = [
    { side: 'bid', price: price - 120, usd: 320_000, ageSec: 240, status: 'aktiv' },
    { side: 'bid', price: price - 400, usd: 2_000_000, ageSec: 5, status: 'aktiv' },
  ];
  const plan = orderPlan({ price, walls, atrPct: 0.3 });
  const inst = plan.orders.find((o) => o.level === price - 120);
  const whale = plan.orders.find((o) => o.level === price - 400);
  assert.equal(inst && inst.why.includes('(institution)'), true);
  assert.equal(whale && whale.why.includes('(val)'), true);
});

/* ------------------------------------------------------------------ */
/* sizingEvent – larm för positionsväxling                             */
/* ------------------------------------------------------------------ */

test('sizingEvent: första läget låses utan larm', () => {
  const r = sizingEvent(null, 'dubbla', 1_000);
  assert.equal(r.event, null);
  assert.equal(r.state.last, 'dubbla');
});

test('sizingEvent: larmar inte förrän läget hållit i 60 s', () => {
  let st = sizingEvent(null, 'behal', 0).state;
  let r = sizingEvent(st, 'dubbla', 10_000, { confirmMs: 60_000, cooldownMs: 0 });
  assert.equal(r.event, null, 'första avvikelsen startar bara kandidaten');
  r = sizingEvent(r.state, 'dubbla', 40_000, { confirmMs: 60_000, cooldownMs: 0 });
  assert.equal(r.event, null, '40 s är för kort');
  r = sizingEvent(r.state, 'dubbla', 71_000, { confirmMs: 60_000, cooldownMs: 0 });
  assert.ok(r.event, 'efter 60 s ska det larma');
  assert.equal(r.event.to, 'dubbla');
  assert.equal(r.event.from, 'behal');
  assert.equal(r.event.loud, true);
});

test('sizingEvent: behåll larmar aldrig men uppdaterar läget', () => {
  let st = sizingEvent(null, 'dubbla', 0).state;
  let r = sizingEvent(st, 'behal', 10_000, { confirmMs: 60_000, cooldownMs: 0 });
  r = sizingEvent(r.state, 'behal', 80_000, { confirmMs: 60_000, cooldownMs: 0 });
  assert.ok(r.event);
  assert.equal(r.event.loud, false);
  assert.equal(r.state.last, 'behal');
});

test('sizingEvent: karens stoppar täta larm', () => {
  let st = sizingEvent(null, 'behal', 0).state;
  let r = sizingEvent(st, 'dubbla', 1_000, { confirmMs: 10_000, cooldownMs: 180_000 });
  r = sizingEvent(r.state, 'dubbla', 20_000, { confirmMs: 10_000, cooldownMs: 180_000 });
  assert.ok(r.event, 'första larmet går fram');
  const t = r.event.at;
  let r2 = sizingEvent(r.state, 'halvera', t + 1_000, { confirmMs: 10_000, cooldownMs: 180_000 });
  r2 = sizingEvent(r2.state, 'halvera', t + 20_000, { confirmMs: 10_000, cooldownMs: 180_000 });
  assert.equal(r2.event, null, 'inom karensen ska inget larm gå');
});

test('sizingEvent: fladder mellan lägen startar om bekräftelsen', () => {
  let st = sizingEvent(null, 'behal', 0).state;
  let r = sizingEvent(st, 'dubbla', 1_000, { confirmMs: 60_000, cooldownMs: 0 });
  r = sizingEvent(r.state, 'halvera', 30_000, { confirmMs: 60_000, cooldownMs: 0 });
  assert.equal(r.event, null);
  assert.equal(r.state.cand, 'halvera');
  r = sizingEvent(r.state, 'halvera', 70_000, { confirmMs: 60_000, cooldownMs: 0 });
  assert.equal(r.event, null, 'bara 40 s sedan kandidaten byttes');
  r = sizingEvent(r.state, 'halvera', 95_000, { confirmMs: 60_000, cooldownMs: 0 });
  assert.ok(r.event);
});
