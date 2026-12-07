/**
 * Röktest för js/feeds.js – kör i node (18+). Kräver global fetch (node 18+)
 * och en WebSocket-implementation. Node 22+ har global WebSocket; på äldre
 * node lånar vi `ws` från /tmp/wsnode om den finns.
 *
 *   node test/feeds.smoke.mjs [sekunder]
 */

const KILL_MS = Number(process.env.FEEDS_KILL_MS || 0);
const WHALE = Number(process.env.FEEDS_WHALE || 0);

if (typeof globalThis.WebSocket !== 'function') {
  try {
    const { createRequire } = await import('node:module');
    const require = createRequire('/tmp/wsnode/');
    const WS = require('ws');
    globalThis.WebSocket = WS;
    console.log('(polyfill: ws från /tmp/wsnode)');
  } catch (e) {
    console.error('Ingen WebSocket-implementation hittad:', e.message);
  }
}

const { createFeeds } = await import('../js/feeds.js');

// Valfri störningstest: stäng varje socket en gång efter KILL_MS för att
// verifiera reconnect + återprenumeration.
if (KILL_MS > 0) {
  const Native = globalThis.WebSocket;
  let killed = 0;
  globalThis.WebSocket = class extends Native {
    constructor(url, protocols) {
      super(url, protocols);
      setTimeout(() => {
        try {
          this.close();
          killed++;
          console.log('(störning: stängde', String(url).slice(0, 46), ')');
        } catch (_) {}
      }, KILL_MS + Math.floor(Math.random() * 500));
    }
  };
  globalThis.__feedsKilled = () => killed;
}

const SECONDS = Number(process.argv[2] || 20);

const counts = { candles: 0, candle: 0, oiHistory: 0, oi: 0, book: 0, trade: 0, liq: 0, status: 0 };
let lastCandles = null;
let lastBook = null;
let lastOi = null;
let lastOiHistory = null;
const trades = [];
const liqs = [];
const statusLog = [];
const candleTimes = new Set();
let bookSpreadOk = 0;
let bucketSet = 10;
let reconnects = 0;
let lastStatusOk = {};

const feeds = createFeeds({
  symbol: 'BTC',
  timeframe: '5m',
  onStatus(map) {
    statusLog.push(JSON.parse(JSON.stringify(map)));
  },
});

feeds.on('candles', (c) => {
  counts.candles++;
  lastCandles = c;
});
feeds.on('candle', (c) => {
  counts.candle++;
  candleTimes.add(c.time);
  if (lastCandles && lastCandles.length) {
    const last = lastCandles[lastCandles.length - 1];
    if (c.time === last.time) {
      last.close = c.close;
      last.high = c.high;
      last.low = c.low;
      last.volume = c.volume;
    } else if (c.time > last.time) {
      lastCandles.push(c);
    }
  }
});
feeds.on('oiHistory', (h) => {
  counts.oiHistory++;
  lastOiHistory = h;
});
feeds.on('oi', (o) => {
  counts.oi++;
  lastOi = o;
});
feeds.on('book', (b) => {
  counts.book++;
  lastBook = b;
  // sanity: bids fallande, asks stigande, alla buckets på bucketSize-grid
  const bs = bucketSet;
  let sorted = true;
  for (let i = 1; i < b.bids.length; i++) if (b.bids[i].price >= b.bids[i - 1].price) sorted = false;
  for (let i = 1; i < b.asks.length; i++) if (b.asks[i].price <= b.asks[i - 1].price) sorted = false;
  const grid = b.bids.concat(b.asks).every((l) => Math.abs(l.price / bs - Math.round(l.price / bs)) < 1e-6);
  if (sorted && grid) bookSpreadOk++;
});
feeds.on('status', (map) => {
  counts.status++;
  for (const [k, v] of Object.entries(map)) {
    if (lastStatusOk[k] === false && v.ok) reconnects++;
    if (lastStatusOk[k] === undefined && !v.ok) lastStatusOk[k] = false;
    lastStatusOk[k] = v.ok;
  }
});
feeds.on('trade', (t) => trades.push(t));
feeds.on('liq', (l) => liqs.push(l));

if (WHALE > 0) feeds.setWhaleUsd(WHALE);
feeds.start();

// Byt bucket mitt i för att verifiera setBucket + att nivåerna följer grid.
setTimeout(() => {
  bucketSet = 25;
  feeds.setBucket(25);
}, Math.round(SECONDS * 0.4 * 1000));

// Byt tidsram mot slutet för att verifiera omladdning av candles + OI.
setTimeout(() => feeds.setTimeframe('1m'), Math.round(SECONDS * 0.75 * 1000));

const t0 = Date.now();
await new Promise((r) => setTimeout(r, SECONDS * 1000));

const price = (n) =>
  Number.isFinite(n) ? n.toLocaleString('sv-SE', { maximumFractionDigits: 1 }) : String(n);

console.log('\n===== RESULTAT efter', ((Date.now() - t0) / 1000).toFixed(1), 's =====');
console.log('events:', counts);

if (lastCandles) {
  const first = lastCandles[0];
  const last = lastCandles[lastCandles.length - 1];
  console.log(
    `candles: ${lastCandles.length} st, ${new Date(first.time * 1000).toISOString()} -> ${new Date(
      last.time * 1000
    ).toISOString()}, senaste close ${price(last.close)}, vol ${last.volume.toFixed(3)} BTC, tf=${feeds.timeframe}`
  );
} else {
  console.log('candles: INGA');
}
console.log(
  'unika live-candle-tider:',
  candleTimes.size,
  '| status-event:',
  counts.status,
  '| ok-efter-fel (inkl. start):',
  reconnects,
  KILL_MS ? '| tvingade stängningar: ' + (globalThis.__feedsKilled ? globalThis.__feedsKilled() : 0) : ''
);

if (lastBook) {
  const mid = lastBook.mid;
  const bestBid = lastBook.bids[0];
  const bestAsk = lastBook.asks[0];
  const downPct = ((lastBook.bids[lastBook.bids.length - 1].price / mid - 1) * 100).toFixed(2);
  const upPct = ((lastBook.asks[lastBook.asks.length - 1].price / mid - 1) * 100).toFixed(2);
  const exOk = new Set();
  let usdSum = 0;
  for (const l of lastBook.bids.concat(lastBook.asks)) {
    usdSum += l.usd;
    for (const k of Object.keys(l.byEx)) exOk.add(k);
  }
  console.log(
    `book: ${lastBook.bids.length} bids / ${lastBook.asks.length} asks, mid ${price(mid)}, ` +
      `spread ${(bestAsk.price - bestBid.price).toFixed(2)}, täckning ${downPct}% / +${upPct}%, bucket ${bucketSet}`
  );
  console.log(
    `book: totalt ${(usdSum / 1e6).toFixed(2)} MUSD i boken, källor: ${[...exOk].join(', ')}, ` +
      `grid/sortering ok i ${bookSpreadOk}/${counts.book} emits`
  );
  // exempel på en stor nivå
  const top = lastBook.bids.concat(lastBook.asks).sort((a, b) => b.usd - a.usd)[0];
  console.log(
    `book: största nivå ${price(top.price)} = ${(top.usd / 1e6).toFixed(2)} MUSD`,
    JSON.stringify(top.byEx, (k, v) => (typeof v === 'number' ? Math.round(v) : v))
  );
} else {
  console.log('book: INGEN');
}

if (lastOi) {
  console.log(
    `oi: ${(lastOi.oiUsd / 1e9).toFixed(3)} md USD / ${lastOi.oiBtc.toFixed(0)} BTC @ ${new Date(
      lastOi.time * 1000
    ).toISOString()}`
  );
} else console.log('oi: INGEN');
console.log(
  `oiHistory: ${lastOiHistory ? lastOiHistory.length + ' punkter' : 'INGEN'}` +
    (lastOiHistory && lastOiHistory.length
      ? ` (${new Date(lastOiHistory[0].time * 1000).toISOString()} -> ${new Date(
          lastOiHistory[lastOiHistory.length - 1].time * 1000
        ).toISOString()}, senaste ${(lastOiHistory[lastOiHistory.length - 1].oiUsd / 1e9).toFixed(2)} md)`
      : '')
);

console.log(`trade-events: ${trades.length}`);
for (const t of trades.slice(0, 5)) {
  console.log(
    `  ${t.ex} ${t.side} ${price(t.price)} $${(t.usd / 1e3).toFixed(0)}k ${new Date(t.ts).toISOString()}`
  );
}
console.log(`liq-events: ${liqs.length}`);
for (const l of liqs.slice(0, 5)) {
  console.log(
    `  ${l.ex} ${l.side} ${price(l.price)} $${(l.usd / 1e3).toFixed(1)}k ${new Date(l.ts).toISOString()}`
  );
}

console.log('\nstatus (getStatus):');
const st = feeds.getStatus();
for (const [k, v] of Object.entries(st)) {
  console.log(
    `  ${k.padEnd(12)} ok=${String(v.ok).padEnd(5)} msg="${v.msg}" lastTs=${
      v.lastTs ? new Date(v.lastTs).toISOString() : '-'
    }`
  );
}

feeds.stop();
await new Promise((r) => setTimeout(r, 300));
console.log('\n(stoppad, avslutar)');
process.exit(0);
