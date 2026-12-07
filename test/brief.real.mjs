/**
 * test/brief.real.mjs — kör beslutslagret mot riktig OKX-data.
 *
 *   node test/brief.real.mjs
 *
 * Hämtar 5m-candles (300), OI-historik (288) och books-full (5000 nivåer)
 * (samma endpoints som test/analytics.real.mjs), bygger en MergedBook med bara
 * OKX (bucket 10 USD, 1 kontrakt = 0.01 BTC), tar fram väggar, likvidations-
 * zoner, volymprofil och trade-idéer och skriver ut hela Brief-läsbart.
 * Avslutar med rimlighetskontroller. Inga påhittade data: flow är null här
 * (whale-trades matas bara i appen av feeds.on('trade')).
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
  bookStats,
  buildBrief,
  orderTicket,
} from '../js/analytics.js';

const OKX = 'https://www.okx.com/api/v5';
const CONTRACT_BTC = 0.01;
const BUCKET = 10;
const RANGE_PCT = 0.03;
const TF_SEC = 300;

const fUsd = (v) =>
  Math.abs(v) >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : Math.abs(v) >= 1e3 ? `$${(v / 1e3).toFixed(0)}K` : `$${v.toFixed(0)}`;
const fPx = (v) => (v == null || Number.isNaN(v) ? '—' : v.toFixed(1).replace(/\B(?=(\d{3})+(?!\d))/g, ' '));
// Två decimaler under 1 %, en över – samma regel som Briefens "… bort"-strängar.
const fPct = (v) =>
  v == null || Number.isNaN(v) ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(Math.abs(v) < 1 ? 2 : 1).replace('.', ',')} %`;

async function getJSON(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'liqmonitor-brief-test/1.0' },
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
  };
}

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail });
  console.log(`  ${ok ? 'OK  ' : 'FEL '} ${name}${detail ? ` — ${detail}` : ''}`);
}

function printBrief(b) {
  console.log('\n===== BRIEF =====');
  console.log(`LUTNING: ${b.bias.dir.toUpperCase()} ${b.bias.conviction} %`);
  console.log(`  ${b.bias.headline}`);
  console.log(`  ${b.bias.sentence}`);

  console.log('\nSCENARIER (sannolikhet / mål / avstånd):');
  for (const s of b.scenarios) {
    console.log(
      `  ${s.label.padEnd(9)} ${String(s.prob).padStart(3)} %   ${s.target == null ? '—' : fPx(s.target).padStart(9)}   ${s.distPct === 0 ? '—' : fPct(s.distPct)}`,
    );
  }
  console.log(`  Horisont: ${b.horizon.text} (${b.horizon.minutes} min) · konfidens ${b.confidence}/5`);

  console.log('\nSIGNALER:');
  for (const c of b.chips) {
    const arrow = c.dir === 'up' ? '↑' : c.dir === 'down' ? '↓' : '→';
    console.log(`  ${arrow} ${c.label.padEnd(12)} vikt ${c.weight.toFixed(1)}  ${c.detail}`);
  }

  console.log('\nREKOMMENDERAD TRADE:');
  if (b.trade) {
    const t = b.trade;
    console.log(`  ${t.dir.toUpperCase()} (${t.kind}) — ${t.label}`);
    const distTxt = `${t.entryDistPct > 0 ? '+' : ''}${String(t.entryDistPct).replace('.', ',')} %`;
    console.log(`  entry ${fPx(t.entry)} (${t.entryType}, ${distTxt} från priset) · SL ${fPx(t.sl)} · TP1 ${fPx(t.tp1)} · TP2 ${fPx(t.tp2)} · R:R ${t.rr}`);
    console.log(`  Varför: ${t.why}`);
    console.log('  Checklista:');
    for (const c of t.checklist) console.log(`    ${c.ok ? '✓' : '✕'} ${c.text}`);
    console.log(`  Invalidering: ${t.invalidation}`);
  } else {
    console.log(`  Inget läge — ${b.noTrade}`);
    if (b.watch) console.log(`  Bevakning: ${b.watch.dir} @ ${fPx(b.watch.price)} — ${b.watch.text}`);
  }

  console.log('\nMAGNETSKALA (närmast först):');
  for (const r of b.ladder.rows) {
    const bar = '█'.repeat(Math.max(1, Math.round(r.strength * 10)));
    console.log(
      `  ${fPx(r.price).padStart(9)}  ${fPct(r.distPct).padStart(12)}  ${fUsd(r.usd).padStart(9)}  ${r.kind.padEnd(5)} ${String(r.ex || '—').padEnd(6)} ${bar}`,
    );
  }
  console.log(`  Närmast upp: ${b.ladder.nearestUp ? fPx(b.ladder.nearestUp.price) : '—'} · närmast ner: ${b.ladder.nearestDown ? fPx(b.ladder.nearestDown.price) : '—'}`);

  console.log('\nSJÄLVTEST:');
  console.log(`  ${b.backtest.note}`);
  console.log(`  samples ${b.backtest.samples} · hits ${b.backtest.hits} · hitRate ${b.backtest.hitRate} · snitt ${b.backtest.avgBars} ljus`);

  console.log('\nFRÅGA 1 – VAR VÄNTAR ORDRARNA:');
  console.log(`  ${b.waiting.text}`);
  console.log(`  sälj ${JSON.stringify(b.waiting.sell)}`);
  console.log(`  köp  ${JSON.stringify(b.waiting.buy)}`);
  console.log(`  summa sälj ${fUsd(b.waiting.sellTotalUsd)} · köp ${fUsd(b.waiting.buyTotalUsd)} inom ${b.waiting.bandPct} %`);

  console.log('\nKORT LUTNING:');
  console.log(`  ${b.bias.short} (säkerhet: ${b.bias.certainty})`);

  console.log('\nORDERPLAN:');
  console.log(`  ${b.plan.note}`);
  for (const o of b.plan.orders) {
    const tp1Pct = (Math.abs(o.tp1 - o.limit) / o.limit) * 100;
    const tp2Pct = (Math.abs(o.tp2 - o.limit) / o.limit) * 100;
    console.log(
      `  ${o.dir === 'long' ? 'KÖP ' : 'SÄLJ'} ${fPx(o.limit)} (${fPct(o.distPct)}) stopp ${fPx(o.sl)} · mål 1 ${fPx(o.tp1)} (${tp1Pct.toFixed(2)} %) · mål 2 ${fPx(o.tp2)} (${tp2Pct.toFixed(2)} %) · vinst/risk ${o.rr} · ${o.quality}`,
    );
    console.log(`     når: ${o.reach ? `${o.reach.pct} % – ${o.reach.text}` : '—'}`);
    console.log(`     ${o.why}`);
  }
  console.log(`  Vila: ${b.plan.idle ? b.plan.idle.text : 'null'}`);

  console.log('\nBEVISETIKETTER:');
  for (const [k, v] of Object.entries(b.evidence)) console.log(`  ${k.padEnd(8)} ${v.label.padEnd(15)} ${v.text}`);

  console.log('\nANTECKNINGAR:');
  for (const n of b.notes) console.log(`  · ${n}`);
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
    `Candles ${candles.length} st, OI ${oi.length} punkter, bok ${book.bids.length}/${book.asks.length} buckets (±3 %, $${BUCKET})`,
  );
  console.log(`Mid ${fPx(mid)} · senaste close ${fPx(price)}`);

  const rawWalls = detectWalls(book, { minUsd: 1_500_000 });
  const tracker = createWallTracker();
  tracker.update(rawWalls, mid, Date.now());
  const walls = tracker.update(rawWalls, mid, Date.now() + 1000);

  const liq = estimateLiqZones(candles, oi, price, { bucket: 25 });
  const wf = whichFirst(price, liq, walls);
  const market = marketState(candles, oi);
  const profile = volumeProfile(candles, 48);
  const stats = bookStats(book, 0.5);
  const targets = towardTargetIdeas(price, wf, walls, liq, market);
  const studs = setupIdeas(price, walls, liq, { atrPct: market.atrPct });

  console.log(`Väggar ${walls.length} · zoner ${liq.above.length}/${liq.below.length} · kandidater ${targets.length} mot-mål + ${studs.length} studs`);
  console.log(`Orderbok ±0,5 %: köp ${fUsd(stats.bidUsd)} / sälj ${fUsd(stats.askUsd)} → obalans ${(stats.imbalance * 100).toFixed(1)} %`);

  const briefInput = {
    price,
    candles,
    liq,
    walls,
    wf,
    market,
    flow: null, // ingen trade-feed i detta skript
    bookStats: stats,
    book,
    profile,
    tfSec: TF_SEC,
    candidates: { targets, studs },
  };
  const brief = buildBrief(briefInput);
  const swing = buildBrief({ ...briefInput, mode: 'swing' });

  printBrief(brief);
  const modeLine = (b) => {
    console.log(`\nLÄGE ${b.mode.label}: band ${b.mode.bandPct} % · mål-tak ${b.mode.tp1MaxPct}/${b.mode.tp2MaxPct} % · ${b.mode.horizonBars} ljus · ${b.horizon.text}`);
    console.log(`  ${b.waiting.text} (${b.waiting.text.length} tecken)`);
    for (const o of b.plan.orders) {
      console.log(`  ${o.dir === 'long' ? 'KÖP ' : 'SÄLJ'} ${fPx(o.limit)} vägg ${fUsd(o.wallUsd)} ${o.tier.label}${o.snappedToBig ? ' (flyttad till stor)' : ''} · mål 1 ${fPx(o.tp1)} · når ${o.reach.pct} % (${o.reach.hits}/${o.reach.samples}, ${o.reach.bars} ljus) · ${o.validText}`);
    }
    console.log(`  ${b.evidence.plan.text}`);
  };
  modeLine(brief);
  modeLine(swing);
  if (process.env.BRIEF_JSON) {
    const modePick = (b) => ({ mode: b.mode, horizon: b.horizon, waiting: b.waiting, orders: b.plan.orders.map((o) => ({ dir: o.dir, limit: o.limit, wallUsd: o.wallUsd, tier: o.tier.key, isBig: o.isBig, snappedToBig: o.snappedToBig, reach: o.reach })) });
    console.log('\nMODEJSON ' + JSON.stringify({ intraday: modePick(brief), swing: modePick(swing) }));
    const pick = { price: brief.price, waiting: brief.waiting, reach0: brief.plan.orders[0]?.reach ?? null, idle: brief.plan.idle, evidence: brief.evidence, short: brief.bias.short, certainty: brief.bias.certainty };
    console.log('\nJSON ' + JSON.stringify(pick, null, 1));
  }

  /* ---------------- Rimlighetskontroller ---------------- */
  console.log('\n== KONTROLLER ==');
  const probSum = brief.scenarios.reduce((s, x) => s + x.prob, 0);
  check('scenarioprocenten summerar till 100', probSum === 100, `${brief.scenarios.map((s) => s.prob).join(' + ')} = ${probSum}`);
  check('exakt 3 scenarier i ordning upp/ner/sidledes', brief.scenarios.map((s) => s.key).join(',') === 'up,down,chop');
  check('konfidens 1–5', Number.isInteger(brief.confidence) && brief.confidence >= 1 && brief.confidence <= 5, String(brief.confidence));
  check('fem chips', brief.chips.length === 5);

  // Meningen ska tala om hur många chips som faktiskt stöder lutningen.
  const chipKey = brief.bias.dir === 'upp' ? 'up' : brief.bias.dir === 'ner' ? 'down' : brief.forecast.pUp >= brief.forecast.pDown ? 'up' : 'down';
  const support = brief.chips.filter((c) => c.dir === chipKey).length;
  let sentenceOk;
  if (brief.bias.dir === 'neutral') {
    sentenceOk = /signalerna delar sig \(\d av 5 pekar (upp|ner)\) – ingen tydlig lutning\.$/.test(brief.bias.sentence);
  } else if (support >= 3) {
    sentenceOk = brief.bias.sentence.endsWith(`– ${support} av 5 signaler pekar ${brief.bias.dir}.`);
  } else {
    sentenceOk = brief.bias.sentence.endsWith(
      `– men bara ${support} av 5 signaler pekar ${brief.bias.dir}, så lutningen kommer från likviditeten och är svag.`,
    );
  }
  check('meningen stämmer med chipsen', sentenceOk, brief.bias.sentence);

  if (brief.trade) {
    const long = brief.trade.dir === 'long';
    check(`trade.sl på rätt sida (${fPx(brief.trade.sl)} vs entry ${fPx(brief.trade.entry)})`, long ? brief.trade.sl < brief.trade.entry : brief.trade.sl > brief.trade.entry);
    check('trade.tp1 på rätt sida', long ? brief.trade.tp1 > brief.trade.entry : brief.trade.tp1 < brief.trade.entry);
    const wantRows = brief.trade.entryDistPct != null && Math.abs(brief.trade.entryDistPct) > 1.2 ? 6 : 5;
    check(
      `checklistan har ${wantRows} rader (5 + limitrad när entry ligger långt bort)`,
      brief.trade.checklist.length === wantRows,
      `${brief.trade.checklist.filter((c) => c.ok).length} av ${brief.trade.checklist.length} ok`,
    );
    const expDist = ((brief.trade.entry - price) / price) * 100;
    check(
      'entryDistPct stämmer med entry och pris',
      Math.abs(brief.trade.entryDistPct - expDist) < 0.01,
      `${fPct(expDist)} vs ${String(brief.trade.entryDistPct).replace('.', ',')} %`,
    );
    check(
      'entryType nu/limit enligt 0,35 %-regeln',
      brief.trade.entryType === (Math.abs(brief.trade.entryDistPct) <= 0.35 ? 'nu' : 'limit'),
      brief.trade.entryType,
    );
    if (brief.trade.entryType === 'limit') {
      check(
        'limit-trade säger att priset måste komma dit först',
        /^Limitorder vid .+ – priset måste komma dit först\./.test(brief.trade.why) && /^LIMITORDER /.test(brief.trade.label),
        brief.trade.why.slice(0, 80),
      );
    }
    check('invalidering nämner rätt sida', brief.trade.invalidation.includes(long ? ' under ' : ' över '), brief.trade.invalidation);
    check('trade finns bara inom 1,2 % från priset', Math.abs(brief.trade.entryDistPct) <= 1.2, `${String(brief.trade.entryDistPct).replace('.', ',')} %`);
  } else {
    check('trade är null och noTrade förklarar varför', typeof brief.noTrade === 'string' && brief.noTrade.length > 0, brief.noTrade);
    check(
      'watch är null eller en konkret bevakning',
      brief.watch == null ||
        (typeof brief.watch.price === 'number' && ['long', 'short'].includes(brief.watch.dir) && /^Bevaka /.test(brief.watch.text)),
      brief.watch ? brief.watch.text : 'null',
    );
    if (brief.watch) {
      check('bevakningen ligger utanför 1,2 %', Math.abs((brief.watch.price - price) / price) > 0.012, `${fPct(((brief.watch.price - price) / price) * 100)} bort`);
    }
  }

  let sorted = true;
  for (let i = 1; i < brief.ladder.rows.length; i++) {
    if (Math.abs(brief.ladder.rows[i - 1].distPct) > Math.abs(brief.ladder.rows[i].distPct)) sorted = false;
  }
  check('ladder sorterad närmast först', sorted, `${brief.ladder.rows.length} rader`);
  check('ladder max 10 rader', brief.ladder.rows.length <= 10);
  check('ladder-styrka 0–1', brief.ladder.rows.every((r) => r.strength >= 0 && r.strength <= 1));
  check('backtest hitRate 0–1', brief.backtest.hitRate >= 0 && brief.backtest.hitRate <= 1, String(brief.backtest.hitRate));
  check('backtest samples <= 48', brief.backtest.samples <= 48, String(brief.backtest.samples));
  const strings = [];
  const walk = (v) => {
    if (typeof v === 'string') strings.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(brief);
  const badString = strings.find((x) => /\d\.\d/.test(x));
  check('alla strängar i svensk form (ingen punkt som decimaltecken)', !badString, badString || '');
  check('notes 0–3 rader', brief.notes.length <= 3);

  /* ---- SPEC 3: nya fält ---- */
  check('brief.price är priset', brief.price === price, String(brief.price));
  const w = brief.waiting;
  const sideOk = (x, sign) => x == null || (Math.sign(x.distPct) === sign && Math.abs(x.distPct) <= 1.5 && ['inst', 'val', null].includes(x.owner));
  check('waiting: sidor inom 1,5 % med rätt tecken', w && w.bandPct === 1.5 && sideOk(w.sell, 1) && sideOk(w.buy, -1), w ? w.text : 'saknas');
  const nearestOk = (x, big, sign) =>
    x == null ? big == null : big == null || (big.usd > x.usd && Math.abs(big.distPct) > Math.abs(x.distPct) && Math.sign(big.distPct) === sign);
  check(
    'waiting: närmaste per sida, biggest null eller större och längre bort',
    nearestOk(w.sell, w.sellBiggest, 1) && nearestOk(w.buy, w.buyBiggest, -1) && /^(Närmaste köpare väntar|Ingen stor köporder|Närmast: )/.test(w.text),
    `sälj ${w.sell?.price ?? '–'} / störst ${w.sellBiggest?.price ?? 'samma'} · köp ${w.buy?.price ?? '–'} / störst ${w.buyBiggest?.price ?? 'samma'}`,
  );
  check(
    'waiting: summor ≥ största vägg',
    w.sellTotalUsd >= ((w.sellBiggest || w.sell)?.usd ?? 0) && w.buyTotalUsd >= ((w.buyBiggest || w.buy)?.usd ?? 0),
    `${fUsd(w.sellTotalUsd)} / ${fUsd(w.buyTotalUsd)}`,
  );
  check('bias.short ≤ 45 tecken', typeof brief.bias.short === 'string' && brief.bias.short.length <= 45, brief.bias.short);
  check('bias.certainty svag/måttlig/stark', ['svag', 'måttlig', 'stark'].includes(brief.bias.certainty), brief.bias.certainty);
  const reachOk = brief.plan.orders.every(
    (o) => o.reach && (o.reach.pct === null || (Number.isInteger(o.reach.pct) && o.reach.pct >= 0 && o.reach.pct <= 100)) && o.reach.samples >= 0 && o.reach.hits <= o.reach.samples,
  );
  check('reach per order: heltal 0–100 eller null', reachOk, brief.plan.orders.map((o) => o.reach?.pct).join(', '));
  const capOk = brief.plan.orders.every(
    (o) => Math.abs(o.tp1 - o.limit) / o.limit <= 0.012 + 1e-4 && Math.abs(o.tp2 - o.limit) / o.limit <= 0.02 + 1e-4,
  );
  check('mål 1 ≤ 1,2 % och mål 2 ≤ 2,0 % från limit', capOk);
  const idle = brief.plan.idle;
  check('plan.idle null eller low < pris < high', idle === null || (idle.low < price && idle.high > price), idle ? idle.text : 'null');
  const EV = ['VERIFIERAT', 'SANNOLIKT', 'EXPERIMENTELLT', 'OKÄNT'];
  const evOk = ['waiting', 'who', 'bias', 'plan', 'sizing'].every(
    (k) => brief.evidence[k] && EV.includes(brief.evidence[k].label) && brief.evidence[k].text.length <= 110,
  );
  check('evidence: fem block med giltig etikett och text ≤ 110 tecken', evOk);
  check('evidence.sizing aldrig SANNOLIKT/VERIFIERAT', ['EXPERIMENTELLT', 'OKÄNT'].includes(brief.evidence.sizing.label));

  // Inga engelska etiketter i någon synlig sträng. Datafält med uppräknade
  // värden (dir:'long', kind:'POC', entryType:'limit' …) är nycklar, inte text.
  const ENUM_KEYS = new Set(['dir', 'kind', 'side', 'key', 'entryType', 'status', 'primary', 'action', 'owner', 'ex', 'topEx', 'certainty']);
  const FORBIDDEN = /long där|short där|candle|R:R|\bPOC\b|\bSL\b|\bTP\d?\b|whale|\bLONG\b|\bSHORT\b|\bentry\b|\bstop\b|\bOI\b|\btrades?\b|\blimit(ar)?\b/i;
  const visible = [];
  const walkV = (v, k) => {
    if (typeof v === 'string') {
      if (!ENUM_KEYS.has(k)) visible.push(v);
    } else if (Array.isArray(v)) v.forEach((x) => walkV(x, k));
    else if (v && typeof v === 'object') for (const [kk, vv] of Object.entries(v)) walkV(vv, kk);
  };
  walkV(brief, '');
  walkV(swing, '');
  const eng = visible.find((x) => FORBIDDEN.test(x));
  /* ---- Orderunderlag ---- */
  {
    const t = orderTicket(brief, 0);
    if (t.ok) console.log('\nORDERUNDERLAG (order 1):\n' + t.text + '\n\nTICKETJSON ' + JSON.stringify(t.json));
    else console.log('\nORDERUNDERLAG: ' + t.reason);
    const o = brief.plan.orders[0];
    check('orderunderlag: samma tal som panelen, svensk text',
      o ? t.ok && t.entry === o.limit && t.tp1 === o.tp1 && t.stop === o.sl && t.rr === o.rr && !FORBIDDEN.test(t.text.replace('BTC-USDT-SWAP', '')) && !/NaN|undefined/.test(t.text) && t.text.length <= 520
        : !t.ok,
      t.ok ? `${t.text.length} tecken` : t.reason);
  }
  /* ---- Lägen och storleksklasser ---- */
  check('intradag: band 1,5 %, tak 1,2/2,0 %, 12 ljus', brief.mode.key === 'intraday' && brief.waiting.bandPct === 1.5 && brief.plan.orders.every((o) => o.reach.bars === 12), brief.horizon.text);
  check(
    'swing: band 5 %, tak 4/7 %, 48 ljus, nästa 2 dygn',
    swing.mode.key === 'swing' && swing.waiting.bandPct === 5 && swing.horizon.text === 'nästa 2 dygn' &&
      swing.plan.orders.every((o) => o.reach.bars === 48 && Math.abs(o.tp1 - o.limit) / o.limit <= 0.04 + 1e-4 && Math.abs(o.tp2 - o.limit) / o.limit <= 0.07 + 1e-4),
    `${swing.plan.orders.length} ordrar`,
  );
  const tierOk = (b) =>
    ['sell', 'buy', 'sellBiggest', 'buyBiggest', 'bigSell', 'bigBuy'].every((k) => b.waiting[k] == null || (b.waiting[k].tier && typeof b.waiting[k].isBig === 'boolean')) &&
    [b.waiting.bigSell, b.waiting.bigBuy].every((x) => x == null || x.usd >= 10_000_000) &&
    b.plan.orders.every((o) => o.tier && typeof o.snappedToBig === 'boolean' && (!o.snappedToBig || o.wallUsd >= 10_000_000));
  check('storleksklasser på väntande ordrar och planordrar (båda lägen)', tierOk(brief) && tierOk(swing));
  check('waiting.text ≤ 140 tecken och nämner storleken (10M eller "stor")', [brief, swing].every((b) => b.waiting.text.length <= 140 && /10M|\bstor\b/.test(b.waiting.text)), `${brief.waiting.text.length}/${swing.waiting.text.length}`);
  check('inga förbjudna engelska ord i Briefens strängar', !eng, eng || `${visible.length} strängar`);

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} kontroller OK`);
  if (failed.length) {
    process.exitCode = 1;
    console.log('Misslyckade:', failed.map((f) => f.name).join(', '));
  }
}

// `node --test test/` plockar upp alla filer i test/ — hoppa över nätanropen då.
if (process.env.NODE_TEST_CONTEXT) {
  console.log('(brief.real.mjs körs inte under test-runnern)');
} else {
  main().catch((err) => {
    console.error('Körning misslyckades:', err.message);
    process.exitCode = 1;
  });
}
