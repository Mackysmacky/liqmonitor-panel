import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ema,
  detectWalls,
  createWallTracker,
  estimateLiqZones,
  topClusters,
  whichFirst,
  volumeProfile,
  setupIdeas,
  towardTargetIdeas,
  marketState,
} from '../js/analytics.js';

/* ------------------------------------------------------------------ */
/* Hjälpare                                                            */
/* ------------------------------------------------------------------ */

function level(price, usd, byEx) {
  return { price, usd, byEx: byEx || { okx: usd } };
}

function candle(time, o, h, l, c, volume = 100) {
  return { time, open: o, high: h, low: l, close: c, volume };
}

/* ------------------------------------------------------------------ */
/* ema                                                                 */
/* ------------------------------------------------------------------ */

test('ema: NaN innan serien är fylld, sedan SMA-seed och korrekt glidning', () => {
  const out = ema([1, 2, 3, 4, 5], 3);
  assert.equal(out.length, 5);
  assert.ok(Number.isNaN(out[0]));
  assert.ok(Number.isNaN(out[1]));
  assert.equal(out[2], 2); // (1+2+3)/3
  assert.equal(out[3], 3); // 4*0.5 + 2*0.5
  assert.equal(out[4], 4);
});

test('ema: för kort serie ger bara NaN, och output-längd matchar input', () => {
  const out = ema([10, 11], 5);
  assert.equal(out.length, 2);
  assert.ok(out.every(Number.isNaN));
  assert.deepEqual(ema([], 3), []);
  assert.deepEqual(ema(null, 3), []);
});

/* ------------------------------------------------------------------ */
/* detectWalls                                                         */
/* ------------------------------------------------------------------ */

test('detectWalls: tröskel max(minUsd, 4*median), sida, distPct och topEx', () => {
  const bids = [];
  for (let i = 1; i <= 20; i++) bids.push(level(100 - i * 0.1, 20_000)); // små nivåer -> median 20k
  bids.push(level(98.0, 5_000_000, { okx: 1_000_000, bybit: 4_000_000 }));
  bids.push(level(97.5, 1_600_000));

  const asks = [];
  for (let i = 1; i <= 20; i++) asks.push(level(100 + i * 0.1, 20_000));
  asks.push(level(102.0, 2_500_000, { binanceFut: 2_500_000 }));
  asks.push(level(101.0, 1_000_000)); // under 1.5M och under 4*median -> inte vägg

  const book = { ts: 0, mid: 100, bids, asks };
  const walls = detectWalls(book);

  const bidWalls = walls.filter((w) => w.side === 'bid');
  const askWalls = walls.filter((w) => w.side === 'ask');

  assert.equal(bidWalls.length, 2);
  assert.equal(askWalls.length, 1);

  const big = bidWalls.find((w) => w.price === 98);
  assert.equal(big.usd, 5_000_000);
  assert.equal(big.topEx, 'bybit');
  assert.equal(big.mult, 5_000_000 / 20_000);
  assert.ok(big.distPct < 0, 'bid ska ha negativ distPct');

  const ask = askWalls[0];
  assert.equal(ask.topEx, 'binanceFut');
  assert.ok(ask.distPct > 0, 'ask ska ha positiv distPct');
});

test('detectWalls: max 6 per sida, sorterat efter usd, ignorerar nivåer utanför ±3%', () => {
  const bids = [];
  for (let i = 1; i <= 20; i++) bids.push(level(100 - i * 0.05, 50_000)); // majoritet små -> median 50k
  for (let i = 1; i <= 6; i++) bids.push(level(100 - 2 - i * 0.1, 3_000_000 + i * 1000));
  bids.push(level(90, 99_000_000)); // utanför 3%
  const book = { mid: 100, bids, asks: [] };
  const walls = detectWalls(book);
  assert.equal(walls.length, 6);
  const usds = walls.map((w) => w.usd);
  assert.deepEqual(usds, [...usds].sort((a, b) => b - a));
  assert.ok(!walls.some((w) => w.price === 90));
});

test('detectWalls: respekterar opts.minUsd', () => {
  const bids = [level(99.5, 600_000), level(99.0, 500_000)];
  const walls = detectWalls({ mid: 100, bids, asks: [] }, { minUsd: 550_000, minMult: 1 });
  assert.equal(walls.length, 1);
  assert.equal(walls[0].price, 99.5);
});

test('detectWalls: tom/trasig bok ger tom lista', () => {
  assert.deepEqual(detectWalls({ bids: [], asks: [] }), []);
  assert.deepEqual(detectWalls(null), []);
});

/* ------------------------------------------------------------------ */
/* createWallTracker                                                   */
/* ------------------------------------------------------------------ */

test('createWallTracker: aktiv -> växer -> krymper -> dragen -> städas efter 60 s', () => {
  const tracker = createWallTracker();
  const wall = (usd) => [{ side: 'bid', price: 99.0, usd, mult: 3, topEx: 'okx', distPct: -1 }];

  let t = 1_700_000_000_000;
  let out = tracker.update(wall(2_000_000), 100, t);
  assert.equal(out.length, 1);
  assert.equal(out[0].status, 'aktiv');
  assert.equal(out[0].ageSec, 0);
  const id = out[0].id;

  out = tracker.update(wall(3_000_000), 100, t + 5_000);
  assert.equal(out[0].id, id, 'samma vägg ska behålla id');
  assert.equal(out[0].status, 'växer');
  assert.equal(out[0].ageSec, 5);
  assert.equal(out[0].peakUsd, 3_000_000);

  out = tracker.update(wall(2_700_000), 100, t + 10_000);
  assert.equal(out[0].status, 'krymper');
  assert.equal(out[0].peakUsd, 3_000_000);

  // Faller >60 % från peak medan priset är inom 0.15 % -> spoof.
  out = tracker.update(wall(500_000), 99.1, t + 15_000);
  assert.equal(out[0].status, 'dragen');
  assert.equal(out[0].usd, 500_000);

  // Kvar i 60 s efter dragning...
  out = tracker.update([], 99.1, t + 60_000);
  assert.equal(out.length, 1);
  assert.equal(out[0].status, 'dragen');

  // ...men inte längre.
  out = tracker.update([], 99.1, t + 15_000 + 61_000);
  assert.equal(out.length, 0);
});

test('createWallTracker: vägg som försvinner långt från priset tas bort direkt', () => {
  const tracker = createWallTracker();
  const t = 1_700_000_000_000;
  tracker.update([{ side: 'ask', price: 103, usd: 4_000_000, mult: 3, topEx: 'okx', distPct: 3 }], 100, t);
  const out = tracker.update([], 100, t + 1000);
  assert.equal(out.length, 0);
});

test('createWallTracker: ny vägg nära priset som försvinner blir dragen', () => {
  const tracker = createWallTracker();
  const t = 1_700_000_000_000;
  tracker.update([{ side: 'ask', price: 100.05, usd: 4_000_000, mult: 3, topEx: 'okx', distPct: 0.05 }], 100, t);
  const out = tracker.update([], 100.02, t + 1000);
  assert.equal(out.length, 1);
  assert.equal(out[0].status, 'dragen');
});

test('createWallTracker: växer/krymper klassas per sida oberoende', () => {
  const tracker = createWallTracker();
  const t = 1_700_000_000_000;
  tracker.update(
    [
      { side: 'bid', price: 99, usd: 2_000_000, mult: 3, topEx: 'okx', distPct: -1 },
      { side: 'ask', price: 101, usd: 2_000_000, mult: 3, topEx: 'okx', distPct: 1 },
    ],
    100,
    t,
  );
  const out = tracker.update(
    [
      { side: 'bid', price: 99, usd: 3_000_000, mult: 3, topEx: 'okx', distPct: -1 },
      { side: 'ask', price: 101, usd: 1_000_000, mult: 3, topEx: 'okx', distPct: 1 },
    ],
    100,
    t + 1000,
  );
  const bid = out.find((w) => w.side === 'bid');
  const ask = out.find((w) => w.side === 'ask');
  assert.equal(bid.status, 'växer');
  assert.equal(ask.status, 'krymper');
});

/* ------------------------------------------------------------------ */
/* estimateLiqZones                                                    */
/* ------------------------------------------------------------------ */

function oiPoints(times, values) {
  return times.map((t, i) => ({ time: t, oiUsd: values[i], oiBtc: values[i] / 100 }));
}

test('estimateLiqZones: zoner ovanför är short-likvidationer, under är long', () => {
  const ts = [0, 300, 600, 900];
  const candles = [
    candle(0, 1000, 1010, 990, 1000),
    candle(300, 1000, 1010, 990, 1000),
    candle(600, 1000, 1005, 995, 1005),
    candle(900, 1005, 1005, 1000, 1002),
  ];
  // OI ökar med 100M USD på candle index 1 (entry = 1000).
  const oi = oiPoints(ts, [1e9, 1.1e9, 1.1e9, 1.1e9]);

  const model = estimateLiqZones(candles, oi, 1002, { bucket: 1 });

  assert.ok(model.above.length > 0);
  assert.ok(model.below.length > 0);
  assert.ok(model.above.every((z) => z.side === 'short' && z.price > 1002));
  assert.ok(model.below.every((z) => z.side === 'long' && z.price < 1002));

  // Stigande respektive fallande pris.
  const abovePrices = model.above.map((z) => z.price);
  assert.deepEqual(abovePrices, [...abovePrices].sort((a, b) => a - b));
  const belowPrices = model.below.map((z) => z.price);
  assert.deepEqual(belowPrices, [...belowPrices].sort((a, b) => b - a));

  // 100x short från entry 1000 ligger på 1000*(1+0.01-0.004) = 1006.
  const z100 = model.above.find((z) => Math.abs(z.price - 1006) < 1);
  assert.ok(z100, 'förväntade 100x short-likvidation vid 1006');
  assert.ok(Math.abs(z100.usd - 1e8 * 0.15 * 0.5) < 1e4);
  assert.equal(model.maxUsd, Math.max(...model.above.map((z) => z.usd), ...model.below.map((z) => z.usd)));
});

test('estimateLiqZones: nivå som handlats igenom tas bort', () => {
  const ts = [0, 300, 600, 900];
  const candles = [
    candle(0, 1000, 1010, 990, 1000),
    candle(300, 1000, 1010, 990, 1000),
    candle(600, 1000, 1005, 995, 1005),
    candle(900, 1005, 1005, 1000, 1002),
  ];
  const oi = oiPoints(ts, [1e9, 1.1e9, 1.1e9, 1.1e9]);
  const before = estimateLiqZones(candles, oi, 1002, { bucket: 1 });
  const had994 = before.below.some((z) => Math.abs(z.price - 994) < 1);
  assert.ok(had994, '100x long-likvidation vid 994 ska finnas innan genombrott');

  // Ny candle som wickar ner till 980 -> 994, 984 och 964 förbrukas.
  const candles2 = [...candles.slice(0, 3), candle(900, 1005, 1005, 980, 1000)];
  const after = estimateLiqZones(candles2, oi, 1000, { bucket: 1 });
  assert.ok(!after.below.some((z) => z.price >= 984), 'förbrukade long-nivåer ska bort');
});

test('estimateLiqZones: minskande OI krymper äldre positioner', () => {
  const ts = [0, 300, 600];
  const candles = [candle(0, 1000, 1000, 1000, 1000), candle(300, 1000, 1000, 1000, 1000), candle(600, 1000, 1000, 1000, 1000)];
  const grow = estimateLiqZones(candles, oiPoints(ts, [1e9, 1.2e9, 1.2e9]), 1000, { bucket: 1 });
  const shrink = estimateLiqZones(candles, oiPoints(ts, [1e9, 1.2e9, 1.0e9]), 1000, { bucket: 1 });
  const sum = (m) => [...m.above, ...m.below].reduce((s, z) => s + z.usd, 0);
  assert.ok(sum(shrink) < sum(grow));
  assert.ok(sum(shrink) >= 0);
});

test('estimateLiqZones: tomma indata ger tom modell', () => {
  const m = estimateLiqZones([], [], 1000);
  assert.deepEqual(m, { above: [], below: [], maxUsd: 0 });
});

/* ------------------------------------------------------------------ */
/* topClusters                                                         */
/* ------------------------------------------------------------------ */

test('topClusters: slår ihop närliggande zoner per sida och sorterar på usd', () => {
  const zones = [
    { price: 100.0, usd: 1_000_000, side: 'short' },
    { price: 100.1, usd: 1_000_000, side: 'short' },
    { price: 100.15, usd: 2_000_000, side: 'short' },
    { price: 102.0, usd: 3_000_000, side: 'short' },
    { price: 99.0, usd: 4_000_000, side: 'long' },
  ];
  const top = topClusters(zones, 3, 0.0025);
  assert.equal(top.length, 3);
  assert.ok(top.every((c, i) => i === 0 || top[i - 1].usd >= c.usd), 'största först');
  const mergedShort = top.find((c) => c.side === 'short' && c.usd === 4_000_000);
  assert.ok(mergedShort, 'short-zonerna 100.0/100.1/100.15 ska slås ihop (1+1+2 M)');
  assert.ok(Math.abs(mergedShort.price - 100.1) < 0.01);
  const longCluster = top.find((c) => c.side === 'long');
  assert.equal(longCluster.price, 99);
  assert.equal(top[2].usd, 3_000_000);
  assert.equal(top[2].price, 102);
});

test('topClusters: slår inte ihop olika sidor eller zoner längre isär än mergeWithin', () => {
  const zones = [
    { price: 100, usd: 1_000_000, side: 'short' },
    { price: 100.1, usd: 1_000_000, side: 'long' },
    { price: 101, usd: 1_000_000, side: 'short' },
  ];
  const top = topClusters(zones, 5, 0.0025);
  assert.equal(top.length, 3);
});

/* ------------------------------------------------------------------ */
/* whichFirst                                                          */
/* ------------------------------------------------------------------ */

test('whichFirst: närmast/starkast upp och ner, poäng summerar till 100', () => {
  const liq = {
    above: [
      { price: 101, usd: 20_000_000, side: 'short' },
      { price: 105, usd: 50_000_000, side: 'short' },
    ],
    below: [{ price: 97, usd: 1_000_000, side: 'long' }],
  };
  const walls = [{ side: 'bid', price: 98.5, usd: 6_000_000, status: 'aktiv', topEx: 'bybit' }];
  const wf = whichFirst(100, liq, walls);

  assert.equal(wf.up.kind, 'likvidation');
  // närmaste signifikanta mål vinner (attraktionen används för poängen)
  assert.equal(wf.up.price, 101);
  assert.ok(wf.up.distPct > 0 && wf.up.distUsd > 0);
  assert.equal(wf.down.kind, 'vägg');
  assert.equal(wf.down.price, 98.5);
  assert.ok(wf.down.distPct > 0 && wf.down.distUsd > 0);
  assert.equal(wf.upScore + wf.downScore, 100);
  assert.ok(wf.upScore >= 0 && wf.upScore <= 100);
});

test('whichFirst: dragna väggar ignoreras', () => {
  const liq = { above: [{ price: 110, usd: 1_000_000, side: 'short' }], below: [{ price: 90, usd: 1_000_000, side: 'long' }] };
  const walls = [{ side: 'bid', price: 99, usd: 90_000_000, status: 'dragen', topEx: 'okx' }];
  const wf = whichFirst(100, liq, walls);
  assert.equal(wf.down.kind, 'likvidation');
  assert.equal(wf.down.price, 90);
});

test('whichFirst: sida utan mål blir null', () => {
  const wf = whichFirst(100, { above: [{ price: 101, usd: 1e6, side: 'short' }], below: [] }, []);
  assert.equal(wf.down, null);
  assert.equal(wf.upScore, 100);
  assert.equal(wf.downScore, 0);
});

/* ------------------------------------------------------------------ */
/* volumeProfile                                                       */
/* ------------------------------------------------------------------ */

test('volumeProfile: bins, POC i tyngsta området och VAH/VAL kring POC', () => {
  const candles = [
    candle(0, 100, 110, 100, 105, 10),
    candle(300, 110, 120, 110, 115, 1),
  ];
  const vp = volumeProfile(candles, 10);

  assert.equal(vp.bins.length, 10);
  const total = vp.bins.reduce((s, b) => s + b.vol, 0);
  assert.ok(Math.abs(total - 11) < 1e-6, 'hela volymen ska fördelas');
  assert.ok(vp.poc < 110, 'POC ska ligga i det tunga 100–110-området');
  assert.ok(vp.val <= vp.poc && vp.poc <= vp.vah);

  const sorted = vp.bins.map((b) => b.price);
  assert.deepEqual(sorted, [...sorted].sort((a, b) => a - b));
});

test('volumeProfile: tom data ger tom profil', () => {
  const vp = volumeProfile([], 48);
  assert.deepEqual(vp.bins, []);
  assert.ok(Number.isNaN(vp.poc));
});

/* ------------------------------------------------------------------ */
/* setupIdeas                                                          */
/* ------------------------------------------------------------------ */

test('setupIdeas: long framför bid-vägg med sl under och tp över priset', () => {
  const price = 46_000;
  const walls = [
    { side: 'bid', price: 45_900, usd: 5_000_000, status: 'aktiv', topEx: 'bybit', mult: 4 },
    { side: 'ask', price: 46_400, usd: 3_000_000, status: 'aktiv', topEx: 'okx', mult: 3 },
  ];
  const liq = { above: [{ price: 46_500, usd: 2_000_000, side: 'short' }], below: [] };
  const ideas = setupIdeas(price, walls, liq);
  const long = ideas.find((i) => i.dir === 'long');

  assert.ok(long, 'förväntade en long-idé');
  assert.equal(long.kind, 'studs');
  assert.ok(long.sl < long.entry && long.entry < price);
  assert.ok(long.tp1 > long.entry && long.tp2 >= long.tp1);
  assert.ok(long.sl < 45_900, 'sl ska ligga under väggen');
  assert.ok(long.rr >= 1.5);
  const rrCalc = (long.tp1 - long.entry) / (long.entry - long.sl);
  assert.ok(Math.abs(rrCalc - long.rr) < 0.01);
  // Avrundat till 0.1
  for (const v of [long.entry, long.sl, long.tp1, long.tp2]) {
    assert.equal(Math.round(v * 10) / 10, v);
  }
});

test('setupIdeas: short framför ask-vägg, spegelvänt', () => {
  const price = 46_000;
  const walls = [
    { side: 'ask', price: 46_100, usd: 6_000_000, status: 'aktiv', topEx: 'okx', mult: 5 },
    { side: 'bid', price: 45_600, usd: 3_000_000, status: 'aktiv', topEx: 'bybit', mult: 3 },
  ];
  const liq = { above: [], below: [{ price: 45_500, usd: 2_000_000, side: 'long' }] };
  const ideas = setupIdeas(price, walls, liq);
  const short = ideas.find((i) => i.dir === 'short');

  assert.ok(short, 'förväntade en short-idé');
  assert.equal(short.kind, 'studs');
  assert.ok(short.sl > short.entry && short.entry > price);
  assert.ok(short.tp1 < short.entry && short.tp2 <= short.tp1);
  assert.ok(short.tp1 > 45_600, 'tp ska ligga över bid-väggen');
  assert.ok(short.rr >= 1.5);
});

test('setupIdeas: ignorerar dragna väggar, för låg rr och max 2 förslag', () => {
  const price = 46_000;
  const dragged = setupIdeas(
    price,
    [{ side: 'bid', price: 45_900, usd: 90_000_000, status: 'dragen', topEx: 'okx' }],
    { above: [{ price: 46_400, usd: 2e6, side: 'short' }], below: [] },
  );
  assert.equal(dragged.length, 0);

  // Väldigt nära mål -> låg rr.
  const tight = setupIdeas(
    price,
    [{ side: 'bid', price: 45_900, usd: 90_000_000, status: 'aktiv', topEx: 'okx' }],
    { above: [{ price: 46_000.2, usd: 2e6, side: 'short' }], below: [] },
  );
  assert.equal(tight.length, 0);

  const many = setupIdeas(price, [
    { side: 'bid', price: 45_900, usd: 5e6, status: 'aktiv', topEx: 'okx' },
    { side: 'bid', price: 45_800, usd: 6e6, status: 'aktiv', topEx: 'okx' },
    { side: 'ask', price: 46_100, usd: 6e6, status: 'aktiv', topEx: 'okx' },
  ], { above: [{ price: 46_600, usd: 2e6, side: 'short' }], below: [{ price: 45_400, usd: 2e6, side: 'long' }] });
  assert.ok(many.length <= 2);
});

/* ------------------------------------------------------------------ */
/* marketState                                                         */
/* ------------------------------------------------------------------ */

test('marketState: stigande serie ger BULLISH, fallande BEARISH', () => {
  const ts = [];
  const up = [];
  const down = [];
  for (let i = 0; i < 80; i++) {
    ts.push(i * 300);
    up.push(candle(i * 300, 100 + i * 10, 105 + i * 10, 95 + i * 10, 100 + i * 10, 10));
    down.push(candle(i * 300, 900 - i * 10, 905 - i * 10, 895 - i * 10, 900 - i * 10, 10));
  }
  const oi = ts.map((t, i) => ({ time: t, oiUsd: 1e9 * (1 + i * 0.002) }));

  const mUp = marketState(up, oi);
  const mDown = marketState(down, oi);

  assert.equal(mUp.trend, 'BULLISH');
  assert.equal(mDown.trend, 'BEARISH');
  assert.ok(mUp.atrPct > 0);
});

test('marketState: OI-förändring 1h/24h i procent', () => {
  const candles = [];
  const oi = [];
  const start = 1_700_000_000;
  for (let i = 0; i <= 288; i++) {
    const t = start + i * 300; // 5m -> 288 punkter = 24h
    candles.push(candle(t, 100, 101, 99, 100, 10));
    // linjär OI-ökning 0 -> 20 % under dygnet => ~0.833 %/h
    oi.push({ time: t, oiUsd: 1e9 * (1 + (i / 288) * 0.2) });
  }
  const m = marketState(candles, oi);
  assert.ok(Math.abs(m.oiChange24hPct - 20) < 0.2, `24h: ${m.oiChange24hPct}`);
  assert.ok(Math.abs(m.oiChange1hPct - (0.2 / 24) * 100) < 0.2, `1h: ${m.oiChange1hPct}`);
});

test('marketState: tom data ger neutrala värden', () => {
  const m = marketState([], []);
  assert.equal(m.trend, 'NEUTRAL');
  assert.equal(m.oiChange1hPct, null);
  assert.equal(m.oiChange24hPct, null);
  assert.equal(m.atrPct, 0);
});

/* ------------------------------------------------------------------ */
/* towardTargetIdeas                                                   */
/* ------------------------------------------------------------------ */

const wfDown = (target, usd = 5_000_000, kind = 'vägg', side = 'bid') => ({
  up: null,
  down: { price: target, usd, kind, side },
  upScore: 0,
  downScore: 100,
});

test('towardTargetIdeas: short mot köpvägg, TP före målet och SL över entry', () => {
  const price = 46_000;
  const ideas = towardTargetIdeas(price, wfDown(45_780), [], null, { atrPct: 0.3 });

  assert.equal(ideas.length, 1);
  const i = ideas[0];
  assert.equal(i.kind, 'mot-mål');
  assert.equal(i.dir, 'short');
  assert.equal(i.entry, 46_000); // entry = price avrundat
  assert.equal(i.label, 'SÄLJ mot köpvägg 45 780');

  // TP före målet (ovanför köpväggen), tp2 närmare målet.
  assert.ok(i.tp1 > 45_780, 'tp1 ska ligga före (över) målet');
  assert.ok(i.tp2 < i.tp1 && i.tp2 > 45_780, 'tp2 närmare målet men före det');
  assert.ok(i.tp1 < price);

  // buffert = max(0.05 % av pris, 0.1 * ATR) = max(23, 13.8) = 23
  assert.equal(i.tp1, 45_803);
  assert.equal(i.tp2, 45_789.2);

  // SL över entry: max(0.6*197, 0.6*138, minsta SL 0,30 % = 138) = 138
  assert.equal(i.sl, 46_138);
  assert.ok(i.sl > i.entry);

  // rr på avrundade priser
  assert.equal(i.rr, Math.round(((i.entry - i.tp1) / (i.sl - i.entry)) * 100) / 100);
  assert.ok(i.rr >= 1.2);
  assert.match(i.reason, /5\.0M/);
  assert.match(i.reason, /0\.48 %/);
});

test('towardTargetIdeas: long mot likvidationszon över priset', () => {
  const price = 46_000;
  const wf = {
    up: { price: 46_800, usd: 2_000_000, kind: 'likvidation', side: 'short' },
    down: null,
    upScore: 100,
    downScore: 0,
  };
  const ideas = towardTargetIdeas(price, wf, [], { above: [{ price: 46_800, usd: 2_400_000, side: 'short' }], below: [] }, { atrPct: 0.35 });

  assert.equal(ideas.length, 1);
  const i = ideas[0];
  assert.equal(i.dir, 'long');
  assert.equal(i.label, 'KÖP mot likv.zon 46 800');
  assert.ok(i.tp1 < 46_800 && i.tp1 > i.entry, 'tp1 före målet');
  assert.ok(i.tp2 > i.tp1 && i.tp2 <= 46_800);
  assert.ok(i.sl < i.entry, 'SL under entry för long');
  assert.equal(i.entry, 46_000);
  assert.ok(i.rr >= 1.2);
  // färsk zonsumma från liq-modellen används i reason
  assert.match(i.reason, /2\.4M/);
});

test('towardTargetIdeas: SL ligger på det större av väggen och minsta avstånd', () => {
  const price = 46_000;

  // Vägg nära entry (0,11 %): minsta SL-avstånd 0,30 % vinner.
  const closeWall = [{ side: 'ask', price: 46_050, usd: 3_000_000, status: 'aktiv', topEx: 'okx' }];
  const a = towardTargetIdeas(price, wfDown(45_780), closeWall, null, { atrPct: 0.3 })[0];
  assert.equal(a.sl, 46_138); // entry + 0,30 %
  assert.ok(a.sl > 46_073, 'stoppen får inte bli tightare än minsta avståndet');

  // Vägg längre bort (0,30 %+): då läggs SL strax bakom väggen.
  const farWall = [{ side: 'ask', price: 46_120, usd: 3_000_000, status: 'aktiv', topEx: 'okx' }];
  const b = towardTargetIdeas(price, wfDown(45_780), farWall, null, { atrPct: 0.3 })[0];
  assert.equal(b.sl, 46_143.1); // 46 120 * 1.0005 – strax bakom väggen
  assert.ok(b.sl - b.entry > (a.sl - a.entry), 'väggen ligger längre bort och ska vinna');
  assert.equal(b.rr, Math.round(((46_000 - 45_803) / (46_143.1 - 46_000)) * 100) / 100);
});

test('towardTargetIdeas: bara mål 0.15–2.5 % bort', () => {
  const price = 46_000;
  assert.equal(towardTargetIdeas(price, wfDown(45_954), [], null, null).length, 0, '0.1 % bort ska filtreras');
  assert.equal(towardTargetIdeas(price, wfDown(44_620), [], null, null).length, 0, '3 % bort ska filtreras');
  // Utan ATR blir minsta SL 0,30 % = 138 USD; ett mål 0,15 % bort ger rr ~0,3 och förkastas.
  assert.equal(towardTargetIdeas(price, wfDown(45_931), [], null, null).length, 0, '0.15 % bort är för tight utan ATR');
  assert.equal(towardTargetIdeas(price, wfDown(45_540), [], null, null).length, 1, '1 % bort ska vara ok');
});

test('towardTargetIdeas: rr under 1.2 förkastas', () => {
  const price = 46_000;
  // Mål 0.152 % bort: reward 47 USD men risk 0.6*ATR = 82.8 -> rr 0.57
  const ideas = towardTargetIdeas(price, wfDown(45_930), [], null, { atrPct: 0.3 });
  assert.equal(ideas.length, 0);
});

test('towardTargetIdeas: riktningen med högst score först, max 2', () => {
  const price = 46_000;
  const wf = {
    up: { price: 46_800, usd: 3_000_000, kind: 'likvidation', side: 'short' },
    down: { price: 45_780, usd: 5_000_000, kind: 'vägg', side: 'bid' },
    upScore: 20,
    downScore: 80,
  };
  const ideas = towardTargetIdeas(price, wf, [], null, { atrPct: 0.3 });
  assert.equal(ideas.length, 2);
  assert.equal(ideas[0].dir, 'short', 'högst score (80) ska komma först');
  assert.equal(ideas[1].dir, 'long');
});

test('towardTargetIdeas: klarar ms = null och ogiltigt pris', () => {
  const ideas = towardTargetIdeas(46_000, wfDown(45_780), [], null, null);
  assert.equal(ideas.length, 1);
  assert.equal(ideas[0].tp1, 45_803); // buffert faller tillbaka på 0.05 %

  assert.deepEqual(towardTargetIdeas(NaN, wfDown(45_780), [], null, null), []);
  assert.deepEqual(towardTargetIdeas(46_000, null, [], null, null), []);
});

test('towardTargetIdeas: avrundar entry till 0.1', () => {
  const ideas = towardTargetIdeas(46_000.07, wfDown(45_780), [], null, null);
  assert.equal(ideas[0].entry, 46_000.1);
});

test('towardTargetIdeas: long tar SL från risken, inte från en nära vägg', () => {
  const price = 46_000;
  const wf = {
    up: { price: 46_800, usd: 2_000_000, kind: 'likvidation', side: 'short' },
    down: null,
    upScore: 100,
    downScore: 0,
  };
  const walls = [{ side: 'bid', price: 45_950, usd: 3_000_000, status: 'aktiv', topEx: 'bybit' }];
  const i = towardTargetIdeas(price, wf, walls, null, { atrPct: 0.35 })[0];

  // risk = max(0,6 x 777, 0,6 x ATR, 0,9 x ATR = 144,9) = 466,2 -> SL 45 533,8.
  assert.equal(i.sl, 45_533.8);
  assert.ok(i.sl < 45_927, 'stoppen ska ligga längre bort än väggen');
  assert.ok(i.entry - i.sl >= (0.9 * 0.35 * price) / 100 - 0.1, 'minst 0,9 x ATR i risk');
  assert.ok(i.sl < i.entry);
});
