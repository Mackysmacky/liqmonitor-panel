/**
 * test/analytics.real.mjs — kör analysmodulen mot riktig OKX-data.
 *
 *   node test/analytics.real.mjs
 *
 * Hämtar 5m-candles (300), OI-historik (288) och books-full (5000 nivåer),
 * bygger en MergedBook (bucket 10 USD, 1 kontrakt = 0.01 BTC) med bara OKX
 * och skriver ut väggar, topp-3 likvidationskluster upp/ner, whichFirst,
 * setupIdeas och marketState. Avslutar med rimlighetskontroller.
 */

import {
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

const OKX = 'https://www.okx.com/api/v5';
const CONTRACT_BTC = 0.01;
const BUCKET = 10;
const RANGE_PCT = 0.03;

const fUsd = (v) =>
  Math.abs(v) >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : Math.abs(v) >= 1e3 ? `$${(v / 1e3).toFixed(0)}K` : `$${v.toFixed(0)}`;
const fPx = (v) => (v == null || Number.isNaN(v) ? '—' : v.toFixed(1).replace(/\B(?=(\d{3})+(?!\d))/g, ' '));
const fPct = (v) => (v == null || Number.isNaN(v) ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`);

async function getJSON(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'liqmonitor-analytics-test/1.0' },
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} för ${url}`);
  const json = await res.json();
  if (json.code !== '0') throw new Error(`OKX code ${json.code}: ${json.msg}`);
  return json.data;
}

function parseCandles(rows) {
  return rows
    .map((r) => ({
      time: Number(r[0]) / 1000,
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[6]), // volCcy = BTC
    }))
    .sort((a, b) => a.time - b.time);
}

function parseOI(rows) {
  return rows
    .map((r) => ({ time: Number(r[0]) / 1000, oiUsd: Number(r[3]), oiBtc: Number(r[2]) }))
    .sort((a, b) => a.time - b.time);
}

function buildBook(data, mid) {
  const buckets = { bid: new Map(), ask: new Map() };
  let bestBid = -Infinity;
  let bestAsk = Infinity;

  for (const [side, rows] of [
    ['bid', data.bids],
    ['ask', data.asks],
  ]) {
    for (const [pxStr, szStr] of rows) {
      const price = Number(pxStr);
      const sz = Number(szStr);
      if (!(price > 0) || !(sz > 0)) continue;
      if (side === 'bid') bestBid = Math.max(bestBid, price);
      else bestAsk = Math.min(bestAsk, price);
      if (mid && Math.abs(price - mid) / mid > RANGE_PCT) continue;
      const bucketPrice = side === 'bid' ? Math.floor(price / BUCKET) * BUCKET : Math.ceil(price / BUCKET) * BUCKET;
      const usd = sz * CONTRACT_BTC * price;
      const m = buckets[side];
      m.set(bucketPrice, (m.get(bucketPrice) || 0) + usd);
    }
  }

  const toLevels = (m, desc) =>
    [...m.entries()]
      .map(([price, usd]) => ({ price, usd, byEx: { okx: usd } }))
      .sort((a, b) => (desc ? b.price - a.price : a.price - b.price));

  return {
    ts: Date.now(),
    mid: mid || (bestBid + bestAsk) / 2,
    bids: toLevels(buckets.bid, true),
    asks: toLevels(buckets.ask, false),
    _bestBid: bestBid,
    _bestAsk: bestAsk,
  };
}

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail });
  console.log(`  ${ok ? 'OK  ' : 'FEL '} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  console.log('Hämtar OKX-data…');
  const [candleRows, oiRows, bookRows] = await Promise.all([
    getJSON(`${OKX}/market/candles?instId=BTC-USDT-SWAP&bar=5m&limit=300`),
    getJSON(`${OKX}/rubik/stat/contracts/open-interest-history?instId=BTC-USDT-SWAP&period=5m&limit=288`),
    getJSON(`${OKX}/market/books-full?instId=BTC-USDT-SWAP&sz=5000`),
  ]);

  const candles = parseCandles(candleRows);
  const oi = parseOI(oiRows);
  const rawBook = bookRows[0];
  const bestBid = Math.max(...rawBook.bids.map((b) => Number(b[0])));
  const bestAsk = Math.min(...rawBook.asks.map((a) => Number(a[0])));
  const mid = (bestBid + bestAsk) / 2;
  const book = buildBook(rawBook, mid);
  const price = candles[candles.length - 1].close;

  console.log(
    `\nCandles: ${candles.length} st (${new Date(candles[0].time * 1000).toISOString()} … ${new Date(candles.at(-1).time * 1000).toISOString()})`,
  );
  console.log(`OI-punkter: ${oi.length} st, senaste ${fUsd(oi.at(-1).oiUsd)}`);
  console.log(`Bok: ${book.bids.length} bid-buckets / ${book.asks.length} ask-buckets (±3 %, bucket $${BUCKET})`);
  console.log(`Mid: ${fPx(mid)} · spread ${(bestAsk - bestBid).toFixed(1)} USD · senaste close ${fPx(price)}`);

  /* ---------------- Väggar ---------------- */
  const rawWalls = detectWalls(book, { minUsd: 1_500_000 });
  const tracker = createWallTracker();
  let tracked = tracker.update(rawWalls, mid, Date.now());
  tracked = tracker.update(rawWalls, mid, Date.now() + 1000); // andra svepet -> ålder/status

  console.log(`\n== VÄGGAR (${tracked.length}, >= max($1.5M, 4×median)) ==`);
  if (tracked.length === 0) console.log('  (inga väggar över tröskeln just nu)');
  for (const w of tracked.slice(0, 10)) {
    console.log(
      `  ${w.side === 'bid' ? 'BID' : 'ASK'} ${fPx(w.price)}  ${fUsd(w.usd).padStart(9)}  ${w.mult.toFixed(1)}×  ${w.topEx || '?'}  ${fPct(w.distPct)}  ${w.status}  ${w.ageSec}s`,
    );
  }

  /* ---------------- Likvidationszoner ---------------- */
  const liq = estimateLiqZones(candles, oi, price, { bucket: 25 });
  const up3 = topClusters(liq.above, 3);
  const down3 = topClusters(liq.below, 3);
  const sum = (arr) => arr.reduce((s, z) => s + z.usd, 0);

  console.log(`\n== LIKVIDATIONSZONER (ESTIMAT, ${liq.above.length} ovan / ${liq.below.length} under, bucket 25) ==`);
  console.log(`  Ovanför priset (short-likvidationer), totalt ${fUsd(sum(liq.above))}:`);
  for (const z of up3) console.log(`    ${fPx(z.price)}  ${fUsd(z.usd).padStart(9)}  (${fPct(((z.price - price) / price) * 100)})`);
  console.log(`  Under priset (long-likvidationer), totalt ${fUsd(sum(liq.below))}:`);
  for (const z of down3) console.log(`    ${fPx(z.price)}  ${fUsd(z.usd).padStart(9)}  (${fPct(((z.price - price) / price) * 100)})`);
  console.log(`  maxUsd i modellen: ${fUsd(liq.maxUsd)}`);

  /* ---------------- whichFirst ---------------- */
  const wf = whichFirst(price, liq, tracked);
  console.log(`\n== VAD NÅR PRISET FÖRST? (EXPERIMENTELLT) ==`);
  const fmtSide = (s) =>
    s ? `${fPx(s.price)} ${s.kind} ${fUsd(s.usd)} (${fPct(s.distPct)}, ${s.distUsd.toFixed(0)} USD)` : 'inget mål';
  console.log(`  UPP   ${fmtSide(wf.up)}`);
  console.log(`  NER   ${fmtSide(wf.down)}`);
  console.log(`  Poäng upp/ned: ${wf.upScore} / ${wf.downScore}`);

  /* ---------------- Setup-idéer ---------------- */
  const ms = marketState(candles, oi);
  const setups = setupIdeas(price, tracked, liq);
  console.log(`\n== TRADE-IDÉER: STUDSPEL (${setups.length}, rr >= 1.5) ==`);
  if (setups.length === 0) console.log('  (inga förslag just nu)');
  for (const s of setups) {
    console.log(
      `  [${s.kind}] ${s.dir.toUpperCase()} ${s.label} | entry ${fPx(s.entry)} sl ${fPx(s.sl)} tp1 ${fPx(s.tp1)} tp2 ${fPx(s.tp2)} | rr ${s.rr}`,
    );
    console.log(`    ${s.reason}`);
  }

  const toward = towardTargetIdeas(price, wf, tracked, liq, ms);
  console.log(`\n== TRADE-IDÉER: MOT MÅLET (${toward.length}, TP före väggen/zonen) ==`);
  if (toward.length === 0) console.log('  (inga mål inom 0.15–2.5 % eller för låg rr)');
  for (const s of toward) {
    console.log(
      `  [${s.kind}] ${s.dir.toUpperCase()} ${s.label} | entry ${fPx(s.entry)} sl ${fPx(s.sl)} tp1 ${fPx(s.tp1)} tp2 ${fPx(s.tp2)} | rr ${s.rr}`,
    );
    console.log(`    ${s.reason}`);
  }

  /* ---------------- Volymprofil + marknadsläge ---------------- */
  const vp = volumeProfile(candles, 48);
  console.log(`\n== VOLYMPROFIL ==\n  POC ${fPx(vp.poc)} · VAH ${fPx(vp.vah)} · VAL ${fPx(vp.val)} · ${vp.bins.length} bins`);

  console.log(
    `\n== MARKNADSLÄGE ==\n  ${ms.trend} · OI 1h ${fPct(ms.oiChange1hPct)} · OI 24h ${fPct(ms.oiChange24hPct)} · ATR ${ms.atrPct.toFixed(2)}%`,
  );

  /* ---------------- Rimlighetskontroller ---------------- */
  console.log('\n== KONTROLLER ==');
  check('mid ligger mellan bästa bid/ask', mid > bestBid && mid < bestAsk);
  check('bids fallande / asks stigande', book.bids.every((l, i, a) => i === 0 || a[i - 1].price > l.price) && book.asks.every((l, i, a) => i === 0 || a[i - 1].price < l.price));
  check('alla zoner ovanför priset är short-likvidationer', liq.above.every((z) => z.side === 'short' && z.price > price));
  check('alla zoner under priset är long-likvidationer', liq.below.every((z) => z.side === 'long' && z.price < price));
  check('zoner ovanför stigande, under fallande', liq.above.every((z, i, a) => i === 0 || a[i - 1].price < z.price) && liq.below.every((z, i, a) => i === 0 || a[i - 1].price > z.price));
  check('top-3-kluster sorterade störst först', [...up3, ...down3].length === 6 && up3.every((z, i, a) => i === 0 || a[i - 1].usd >= z.usd) && down3.every((z, i, a) => i === 0 || a[i - 1].usd >= z.usd));
  check('whichFirst-poäng summerar till 100', wf.upScore + wf.downScore === 100);
  check('whichFirst upp är över priset', !wf.up || wf.up.price > price);
  check('whichFirst ned är under priset', !wf.down || wf.down.price < price);
  check('whichFirst distanser är positiva', (!wf.up || (wf.up.distUsd > 0 && wf.up.distPct > 0)) && (!wf.down || (wf.down.distUsd > 0 && wf.down.distPct > 0)));
  for (const s of setups) {
    const long = s.dir === 'long';
    check(
      `${s.dir}: sl på rätt sida (${fPx(s.sl)})`,
      long ? s.sl < s.entry : s.sl > s.entry,
    );
    check(`${s.dir}: tp1 på rätt sida`, long ? s.tp1 > s.entry : s.tp1 < s.entry);
    check(`${s.dir}: rr korrekt`, Math.abs(s.rr - (long ? (s.tp1 - s.entry) / (s.entry - s.sl) : (s.entry - s.tp1) / (s.sl - s.entry))) < 0.01, `beräknad ${(long ? (s.tp1 - s.entry) / (s.entry - s.sl) : (s.entry - s.tp1) / (s.sl - s.entry)).toFixed(2)}`);
  }
  for (const s of toward) {
    const target = s.dir === 'long' ? wf.up?.price : wf.down?.price;
    const long = s.dir === 'long';
    check(`mot-mål ${s.dir}: sl på rätt sida (${fPx(s.sl)})`, long ? s.sl < s.entry : s.sl > s.entry);
    check(
      `mot-mål ${s.dir}: tp1 före målet (${fPx(s.tp1)} vs ${fPx(target)})`,
      long ? s.tp1 < target && s.tp1 > s.entry : s.tp1 > target && s.tp1 < s.entry,
    );
    check(
      `mot-mål ${s.dir}: tp2 mellan tp1 och målet`,
      long ? s.tp2 > s.tp1 && s.tp2 <= target : s.tp2 < s.tp1 && s.tp2 >= target,
    );
    check(
      `mot-mål ${s.dir}: rr korrekt`,
      Math.abs(s.rr - (long ? (s.tp1 - s.entry) / (s.entry - s.sl) : (s.entry - s.tp1) / (s.sl - s.entry))) < 0.01,
    );
    check(`mot-mål ${s.dir}: rr >= 1.2`, s.rr >= 1.2);
  }
  check('volymprofil: val <= poc <= vah', vp.val <= vp.poc && vp.poc <= vp.vah);

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} kontroller OK`);
  if (failed.length) {
    process.exitCode = 1;
    console.log('Misslyckade:', failed.map((f) => f.name).join(', '));
  }
}

// `node --test test/` plockar upp alla filer i test/ — hoppa över nätanropen då
// så att enhetstesterna kan köras offline.
if (process.env.NODE_TEST_CONTEXT) {
  console.log('(analytics.real.mjs körs inte under test-runnern)');
} else {
  main().catch((err) => {
    console.error('Körning misslyckades:', err.message);
    process.exitCode = 1;
  });
}
