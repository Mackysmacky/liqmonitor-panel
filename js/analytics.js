/**
 * js/analytics.js — rena analysfunktioner för Likviditetsmonitor (BTC).
 *
 * Inga DOM-, nät- eller lagringsanrop. Alla funktioner är deterministiska
 * givet sina indata; enda undantaget är createWallTracker() som håller
 * tidsstate mellan update()-anrop.
 *
 * Allt som är modellberäknat (likvidationszoner, whichFirst) ska i UI märkas
 * "ESTIMAT"; rådata (böcker, candles, OI) är "LIVE".
 */

/* ------------------------------------------------------------------ */
/* Hjälpare                                                            */
/* ------------------------------------------------------------------ */

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** Median av en lista tal (ignorerar icke-numeriska). 0 om tom. */
export function median(values) {
  const arr = (values || []).filter(isNum).slice().sort((a, b) => a - b);
  if (arr.length === 0) return 0;
  const mid = arr.length >> 1;
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

const round1 = (v) => Math.round(v * 10) / 10;
const round2 = (v) => Math.round(v * 100) / 100;

/** Kompakt USD-sträng: 12_400_000 -> "$12.4M". */
function fmtUsd(usd) {
  if (!isNum(usd)) return "$—";
  const a = Math.abs(usd);
  if (a >= 1e9) return `$${(usd / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `$${(usd / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `$${Math.round(usd / 1e3)}K`;
  return `$${Math.round(usd)}`;
}

/** Pris med tusentalsavgränsare: 46788.42 -> "46 788.4". */
function fmtPrice(p) {
  if (!isNum(p)) return "—";
  const rounded = Math.abs(p) >= 1000 ? Math.round(p * 10) / 10 : Math.round(p * 100) / 100;
  const [int, dec] = String(rounded).split('.');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return dec ? `${grouped}.${dec}` : grouped;
}

/* ------------------------------------------------------------------ */
/* EMA                                                                 */
/* ------------------------------------------------------------------ */

/**
 * Exponential moving average, seedad med SMA av de första `period` värdena.
 * Returnerar en array med samma längd som indata; NaN innan serien är fylld.
 *
 * @param {number[]} values
 * @param {number} period
 * @returns {number[]}
 */
export function ema(values, period) {
  const src = Array.isArray(values) ? values : [];
  const out = new Array(src.length).fill(NaN);
  const p = Math.floor(period);
  if (!(p > 0) || src.length < p) return out;

  let sum = 0;
  for (let i = 0; i < p; i++) {
    sum += isNum(src[i]) ? src[i] : 0;
  }
  let prev = sum / p;
  out[p - 1] = prev;
  const k = 2 / (p + 1);
  for (let i = p; i < src.length; i++) {
    const v = isNum(src[i]) ? src[i] : prev;
    prev = v * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Order book-väggar                                                   */
/* ------------------------------------------------------------------ */

function bookMid(book) {
  if (isNum(book?.mid) && book.mid > 0) return book.mid;
  const bid = book?.bids?.[0]?.price;
  const ask = book?.asks?.[0]?.price;
  if (isNum(bid) && isNum(ask)) return (bid + ask) / 2;
  return isNum(bid) ? bid : isNum(ask) ? ask : NaN;
}

function topExchange(byEx) {
  if (!byEx || typeof byEx !== 'object') return null;
  let best = null;
  let bestUsd = -Infinity;
  for (const [ex, usd] of Object.entries(byEx)) {
    if (isNum(usd) && usd > bestUsd) {
      bestUsd = usd;
      best = ex;
    }
  }
  return best;
}

/**
 * Hitta order book-väggar: nivåer vars notional är >= max(minUsd, minMult * median)
 * för sin sida inom ±rangePct från mid. Max `maxPerSide` per sida, störst först.
 *
 * @param {{mid:number,bids:Array,asks:Array}} book MergedBook
 * @param {{minUsd?:number,minMult?:number,maxPerSide?:number,rangePct?:number}} [opts]
 * @returns {Array<{side:'bid'|'ask',price:number,usd:number,mult:number,topEx:string|null,distPct:number}>}
 */
export function detectWalls(book, opts = {}) {
  const minUsd = isNum(opts.minUsd) ? opts.minUsd : 1_500_000;
  const minMult = isNum(opts.minMult) ? opts.minMult : 4;
  const maxPerSide = isNum(opts.maxPerSide) ? opts.maxPerSide : 6;
  const rangePct = isNum(opts.rangePct) ? opts.rangePct : 0.03;

  const mid = bookMid(book);
  if (!isNum(mid) || mid <= 0) return [];

  const result = [];
  for (const [side, levels] of [
    ['bid', book.bids || []],
    ['ask', book.asks || []],
  ]) {
    const inRange = levels.filter(
      (l) => l && isNum(l.price) && isNum(l.usd) && l.usd > 0 && Math.abs(l.price - mid) / mid <= rangePct,
    );
    if (inRange.length === 0) continue;

    const med = median(inRange.map((l) => l.usd));
    const threshold = Math.max(minUsd, minMult * (med > 0 ? med : 0));

    const walls = inRange
      .filter((l) => l.usd >= threshold)
      .map((l) => ({
        side,
        price: l.price,
        usd: l.usd,
        mult: med > 0 ? l.usd / med : Infinity,
        topEx: topExchange(l.byEx),
        distPct: ((l.price - mid) / mid) * 100,
      }))
      .sort((a, b) => b.usd - a.usd)
      .slice(0, maxPerSide);

    result.push(...walls);
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Wall tracker (spoof-detektion)                                      */
/* ------------------------------------------------------------------ */

/**
 * Spårar väggar mellan bokuppdateringar och klassar dem:
 *   'aktiv'   – stabil storlek
 *   'växer'   – >growPct större än förra uppdateringen
 *   'krymper' – >growPct mindre än förra uppdateringen
 *   'dragen'  – försvann eller föll >60 % medan priset var inom 0.15 %
 *               (spoof-indikator). Behålls i dragRetentionSec för visning.
 *
 * @param {{matchPct?:number,growPct?:number,dragProximityPct?:number,
 *          dragDropRatio?:number,dragRetentionSec?:number,staleSec?:number}} [opts]
 * @returns {{update:(walls:Array, mid:number, ts:number)=>Array}}
 */
export function createWallTracker(opts = {}) {
  const matchPct = isNum(opts.matchPct) ? opts.matchPct : 0.0004;
  const growPct = isNum(opts.growPct) ? opts.growPct : 0.05;
  const dragProximityPct = isNum(opts.dragProximityPct) ? opts.dragProximityPct : 0.0015;
  const dragDropRatio = isNum(opts.dragDropRatio) ? opts.dragDropRatio : 0.4;
  const dragRetentionMs = (isNum(opts.dragRetentionSec) ? opts.dragRetentionSec : 60) * 1000;
  const staleMs = (isNum(opts.staleSec) ? opts.staleSec : 600) * 1000;

  /** id -> record */
  let records = new Map();
  let nextId = 1;

  const near = (price, mid) =>
    isNum(mid) && Math.abs(mid - price) / price <= dragProximityPct;

  function update(walls, mid, ts) {
    const now = isNum(ts) ? ts : Date.now();
    const incoming = Array.isArray(walls) ? walls : [];
    const used = new Set();

    // 1) Matcha inkommande väggar mot befintliga (samma sida, närmast pris).
    for (const w of incoming) {
      if (!w || !isNum(w.price) || !isNum(w.usd)) continue;
      let best = null;
      let bestDiff = Infinity;
      for (const rec of records.values()) {
        if (used.has(rec.id) || rec.side !== w.side) continue;
        if (rec.draggedAt != null) continue; // dragna återuppstår inte
        const diff = Math.abs(rec.price - w.price);
        if (diff <= w.price * matchPct && diff < bestDiff) {
          best = rec;
          bestDiff = diff;
        }
      }

      if (best) {
        used.add(best.id);
        const prevUsd = best.usd;
        best.price = w.price;
        best.usd = w.usd;
        best.topEx = w.topEx ?? best.topEx;
        best.mult = isNum(w.mult) ? w.mult : best.mult;
        best.distPct = w.distPct ?? ((w.price - mid) / mid) * 100;
        best.peakUsd = Math.max(best.peakUsd, w.usd);
        best.lastUpdate = now;

        const droppedHard = w.usd <= best.peakUsd * dragDropRatio;
        if (droppedHard && near(w.price, mid)) {
          best.status = 'dragen';
          best.draggedAt = now;
        } else if (w.usd > prevUsd * (1 + growPct)) {
          best.status = 'växer';
        } else if (w.usd < prevUsd * (1 - growPct)) {
          best.status = 'krymper';
        } else {
          best.status = 'aktiv';
        }
      } else {
        const rec = {
          id: nextId++,
          side: w.side,
          price: w.price,
          usd: w.usd,
          mult: w.mult ?? 1,
          topEx: w.topEx ?? null,
          distPct: w.distPct ?? ((w.price - mid) / mid) * 100,
          peakUsd: w.usd,
          firstSeen: now,
          lastUpdate: now,
          status: 'aktiv',
          draggedAt: null,
        };
        records.set(rec.id, rec);
        used.add(rec.id);
      }
    }

    // 2) Poster som inte längre finns i boken.
    for (const rec of Array.from(records.values())) {
      if (used.has(rec.id)) continue;
      if (rec.draggedAt != null) continue; // redan dragen, hanteras i städning
      if (near(rec.price, mid)) {
        rec.status = 'dragen';
        rec.draggedAt = now;
      } else {
        records.delete(rec.id);
      }
    }

    // 3) Städa: dragna äldre än retention, samt stale poster.
    for (const rec of Array.from(records.values())) {
      if (rec.draggedAt != null && now - rec.draggedAt > dragRetentionMs) {
        records.delete(rec.id);
      } else if (rec.draggedAt == null && now - rec.lastUpdate > staleMs) {
        records.delete(rec.id);
      }
    }

    // 4) Bygg publik lista.
    const out = [];
    for (const rec of records.values()) {
      out.push({
        id: rec.id,
        side: rec.side,
        price: rec.price,
        usd: rec.usd,
        mult: rec.mult,
        topEx: rec.topEx,
        distPct: rec.distPct,
        firstSeen: rec.firstSeen,
        ageSec: Math.max(0, Math.round((now - rec.firstSeen) / 1000)),
        peakUsd: rec.peakUsd,
        status: rec.status,
      });
    }
    out.sort((a, b) => b.usd - a.usd);
    return out;
  }

  return { update };
}

/* ------------------------------------------------------------------ */
/* Likvidationszoner (modell)                                          */
/* ------------------------------------------------------------------ */

/** Hävstångsfördelning enligt spec. */
export const DEFAULT_LEVERAGE_MIX = [
  [5, 0.10],
  [10, 0.25],
  [25, 0.30],
  [50, 0.20],
  [100, 0.15],
];

const MAINTENANCE_MARGIN = 0.004; // 0.4 % underhållsmarginal i modellen

/**
 * Uppskatta var likvidationskluster ligger utifrån OI-förändringar per candle.
 *
 * Modell: varje candle där OI (USD) ökar ger nya positioner = ΔOI, fördelade
 * 50/50 long/short och över hävstångsmixen. Entry = (h+l+c)/3.
 *   liqLong  = entry * (1 - 1/L + 0.004)
 *   liqShort = entry * (1 + 1/L - 0.004)
 * När OI minskar stängs de äldsta positionerna först (proportionellt mot sin
 * storlek). En nivå anses förbrukad om priset efter entry handlats igenom den.
 *
 * @param {Array<{time:number,open:number,high:number,low:number,close:number}>} candles stigande
 * @param {Array<{time:number,oiUsd:number}>} oiHistory stigande
 * @param {number} currentPrice
 * @param {{bucket?:number,leverageMix?:Array<[number,number]>}} [opts]
 * @returns {{above:Array<{price:number,usd:number,side:'short'}>,below:Array<{price:number,usd:number,side:'long'}>,maxUsd:number}}
 */
export function estimateLiqZones(candles, oiHistory, currentPrice, opts = {}) {
  const bucket = isNum(opts.bucket) && opts.bucket > 0 ? opts.bucket : 25;
  const mix = Array.isArray(opts.leverageMix) && opts.leverageMix.length
    ? opts.leverageMix
    : DEFAULT_LEVERAGE_MIX;

  const cs = (Array.isArray(candles) ? candles : [])
    .filter((c) => c && isNum(c.time) && isNum(c.high) && isNum(c.low) && isNum(c.close))
    .slice()
    .sort((a, b) => a.time - b.time);

  const empty = { above: [], below: [], maxUsd: 0 };
  if (cs.length === 0) return empty;

  const price = isNum(currentPrice) ? currentPrice : cs[cs.length - 1].close;

  // OI per candle-tid.
  const oiByTime = new Map();
  for (const p of Array.isArray(oiHistory) ? oiHistory : []) {
    if (p && isNum(p.time) && isNum(p.oiUsd)) oiByTime.set(p.time, p.oiUsd);
  }

  /** lot: {i (candleindex), liq, side, usd} — insättningsordning = ålder */
  const lots = [];
  let prevOi = null;

  for (let i = 0; i < cs.length; i++) {
    const c = cs[i];
    const oi = oiByTime.get(c.time);
    if (!isNum(oi)) continue;

    if (prevOi != null) {
      const delta = oi - prevOi;
      if (delta > 0) {
        const entry = (c.high + c.low + c.close) / 3;
        for (const [lev, share] of mix) {
          if (!isNum(lev) || lev <= 1 || !isNum(share) || share <= 0) continue;
          const usd = delta * share * 0.5; // 50/50 long/short
          if (usd <= 0) continue;
          lots.push({ i, side: 'long', liq: entry * (1 - 1 / lev + MAINTENANCE_MARGIN), usd });
          lots.push({ i, side: 'short', liq: entry * (1 + 1 / lev - MAINTENANCE_MARGIN), usd });
        }
      } else if (delta < 0) {
        let remaining = -delta;
        for (const lot of lots) {
          if (remaining <= 0) break;
          const cut = Math.min(lot.usd, remaining);
          lot.usd -= cut;
          remaining -= cut;
        }
        // Ta bort helt stängda loter.
        for (let k = lots.length - 1; k >= 0; k--) {
          if (lots[k].usd <= 1e-6) lots.splice(k, 1);
        }
      }
    }
    prevOi = oi;
  }

  // Suffix-min/max för snabb "har priset handlats igenom nivån efter entry?".
  const n = cs.length;
  const suffixMinLow = new Array(n + 1).fill(Infinity);
  const suffixMaxHigh = new Array(n + 1).fill(-Infinity);
  for (let i = n - 1; i >= 0; i--) {
    suffixMinLow[i] = Math.min(suffixMinLow[i + 1], cs[i].low);
    suffixMaxHigh[i] = Math.max(suffixMaxHigh[i + 1], cs[i].high);
  }

  const buckets = new Map(); // "side|price" -> usd
  for (const lot of lots) {
    if (lot.usd <= 0) continue;
    // Förbrukad om en senare candle wickat igenom nivån.
    if (lot.i + 1 < n) {
      if (lot.side === 'long' ? suffixMinLow[lot.i + 1] <= lot.liq : suffixMaxHigh[lot.i + 1] >= lot.liq) {
        continue;
      }
    }
    const zPrice = Math.round(lot.liq / bucket) * bucket;
    const key = `${lot.side}|${zPrice}`;
    buckets.set(key, (buckets.get(key) || 0) + lot.usd);
  }

  const above = [];
  const below = [];
  for (const [key, usd] of buckets) {
    const [side, pStr] = key.split('|');
    const zPrice = Number(pStr);
    if (side === 'short' && zPrice > price) above.push({ price: zPrice, usd, side: 'short' });
    else if (side === 'long' && zPrice < price) below.push({ price: zPrice, usd, side: 'long' });
  }
  above.sort((a, b) => a.price - b.price);
  below.sort((a, b) => b.price - a.price);

  let maxUsd = 0;
  for (const z of above) maxUsd = Math.max(maxUsd, z.usd);
  for (const z of below) maxUsd = Math.max(maxUsd, z.usd);

  return { above, below, maxUsd };
}

/* ------------------------------------------------------------------ */
/* Kluster                                                             */
/* ------------------------------------------------------------------ */

/**
 * Slå ihop närliggande zoner (inom mergeWithin relativt pris, kedjat) och
 * returnera de n största klustren, största först. Zoner med olika `side`
 * slås aldrig ihop.
 *
 * @param {Array<{price:number,usd:number,side?:string}>} zones
 * @param {number} [n=3]
 * @param {number} [mergeWithin=0.0025]
 * @returns {Array<{price:number,usd:number,side:string}>}
 */
export function topClusters(zones, n = 3, mergeWithin = 0.0025) {
  const list = (Array.isArray(zones) ? zones : []).filter(
    (z) => z && isNum(z.price) && isNum(z.usd) && z.usd > 0,
  );
  if (list.length === 0) return [];

  const groups = new Map();
  for (const z of list) {
    const side = z.side || 'na';
    if (!groups.has(side)) groups.set(side, []);
    groups.get(side).push(z);
  }

  const clusters = [];
  for (const [side, arr] of groups) {
    arr.sort((a, b) => a.price - b.price);
    let cur = null;
    for (const z of arr) {
      if (cur && (z.price - cur.lastPrice) / cur.lastPrice <= mergeWithin) {
        cur.usd += z.usd;
        cur.wsum += z.price * z.usd;
        cur.lastPrice = z.price;
      } else {
        if (cur) clusters.push(cur);
        cur = { side, usd: z.usd, wsum: z.price * z.usd, lastPrice: z.price, price: z.price };
      }
    }
    if (cur) clusters.push(cur);
  }

  return clusters
    .map((c) => ({ price: round2(c.wsum / c.usd), usd: c.usd, side: c.side === 'na' ? undefined : c.side }))
    .sort((a, b) => b.usd - a.usd)
    .slice(0, Math.max(0, n));
}

/* ------------------------------------------------------------------ */
/* Vad når priset först?                                               */
/* ------------------------------------------------------------------ */

/**
 * EXPERIMENTELL: "vad når priset först?".
 * Målet per riktning = närmaste signifikanta nivå (>= 5 % av största målet i
 * samma riktning) bland likvidationskluster och väggar. Poängen 0–100 är
 * attraktionen usd / distans^1.2 normaliserad mellan upp och ner.
 *
 * distUsd/distPct är belopp (positiva) i båda riktningarna.
 * Sidan som saknar mål returneras som null.
 *
 * @param {number} price
 * @param {{above:Array,below:Array}} liq
 * @param {Array} walls TrackedWall[]
 */
export function whichFirst(price, liq, walls = []) {
  const p = isNum(price) ? price : NaN;
  const empty = { up: null, down: null, upScore: 50, downScore: 50 };
  if (!isNum(p) || p <= 0) return empty;

  const cands = { up: [], down: [] };

  // Kandidater på likvidationssidan är kluster (inte enskilda bucketar) så att
  // små bullerzoner inte kan bli "först"-svaret.
  for (const z of topClusters(liq?.above || [], 12, 0.0025)) {
    if (isNum(z.price) && z.price > p) cands.up.push({ price: z.price, usd: z.usd, kind: 'likvidation', side: 'short' });
  }
  for (const z of topClusters(liq?.below || [], 12, 0.0025)) {
    if (isNum(z.price) && z.price < p) cands.down.push({ price: z.price, usd: z.usd, kind: 'likvidation', side: 'long' });
  }
  for (const w of Array.isArray(walls) ? walls : []) {
    if (!w || !isNum(w.price) || !isNum(w.usd) || w.status === 'dragen') continue;
    if (w.usd <= 0) continue;
    if (w.price > p) cands.up.push({ price: w.price, usd: w.usd, kind: 'vägg', side: 'ask', ex: w.topEx });
    else if (w.price < p) cands.down.push({ price: w.price, usd: w.usd, kind: 'vägg', side: 'bid', ex: w.topEx });
  }

  const score = (c) => c.usd / Math.pow(Math.max(Math.abs(c.price - p), 1), 1.2);

  // "Vad når priset först?" = närmaste mål som är signifikant (>= 5 % av
  // största målet i samma riktning). Attraktionen används sedan för poängen.
  const MIN_SHARE = 0.05;
  const nearest = (arr) => {
    if (arr.length === 0) return null;
    // Signifikans räknas per typ: väggar (riktiga $ i boken) och likvidations-
    // estimat (modell-$, kan vara volymproxy) har olika skala och får inte dränka varandra.
    const maxByKind = {};
    for (const c of arr) maxByKind[c.kind] = Math.max(maxByKind[c.kind] || 0, c.usd);
    let b = null;
    let bd = Infinity;
    for (const c of arr) {
      if (c.usd < maxByKind[c.kind] * MIN_SHARE) continue;
      const d = Math.abs(c.price - p);
      if (d < bd || (d === bd && c.usd > b.usd)) {
        b = c;
        bd = d;
      }
    }
    return b;
  };

  const upC = nearest(cands.up);
  const downC = nearest(cands.down);
  const upAtt = upC ? score(upC) : 0;
  const downAtt = downC ? score(downC) : 0;
  const total = upAtt + downAtt;
  // Avrunda bara upp och spegla, så att poängen alltid summerar till 100.
  const upScore = total > 0 ? Math.round((upAtt / total) * 100) : 50;

  const pack = (c) =>
    c
      ? {
          price: c.price,
          usd: c.usd,
          kind: c.kind,
          side: c.side,
          ex: c.ex ?? null,
          distUsd: Math.abs(c.price - p),
          distPct: (Math.abs(c.price - p) / p) * 100,
        }
      : null;

  return {
    up: pack(upC),
    down: pack(downC),
    upScore,
    downScore: 100 - upScore,
  };
}

/* ------------------------------------------------------------------ */
/* Volymprofil                                                         */
/* ------------------------------------------------------------------ */

/**
 * Volymprofil: fördela varje candles volym jämnt över dess high–low-span.
 * POC = bin med mest volym. VAH/VAL = gränserna för value area (70 %) som
 * expanderas från POC till grannbinet med mest volym.
 *
 * @param {Array<{high:number,low:number,volume:number}>} candles
 * @param {number} [bins=48]
 * @returns {{bins:Array<{price:number,vol:number}>,poc:number,vah:number,val:number}}
 */
export function volumeProfile(candles, bins = 48) {
  const list = (Array.isArray(candles) ? candles : []).filter(
    (c) => c && isNum(c.high) && isNum(c.low) && isNum(c.volume) && c.volume > 0,
  );
  const nb = Math.max(1, Math.floor(bins) || 48);
  const empty = { bins: [], poc: NaN, vah: NaN, val: NaN };
  if (list.length === 0) return empty;

  let min = Infinity;
  let max = -Infinity;
  for (const c of list) {
    min = Math.min(min, c.low);
    max = Math.max(max, c.high);
  }
  if (!(max > min)) {
    const vol = list.reduce((s, c) => s + c.volume, 0);
    return { bins: [{ price: min, vol }], poc: min, vah: min, val: min };
  }

  const width = (max - min) / nb;
  const vols = new Array(nb).fill(0);

  for (const c of list) {
    const span = c.high - c.low;
    if (!(span > 0) || c.high === c.low) {
      const idx = Math.min(nb - 1, Math.max(0, Math.floor((c.close - min) / width)));
      vols[idx] += c.volume;
      continue;
    }
    const perDollar = c.volume / span;
    const first = Math.min(nb - 1, Math.max(0, Math.floor((c.low - min) / width)));
    const last = Math.min(nb - 1, Math.max(0, Math.floor((c.high - min) / width)));
    for (let i = first; i <= last; i++) {
      const lo = min + i * width;
      const hi = lo + width;
      const overlap = Math.min(hi, c.high) - Math.max(lo, c.low);
      if (overlap > 0) vols[i] += overlap * perDollar;
    }
  }

  const totalVol = vols.reduce((s, v) => s + v, 0);
  let pocIdx = 0;
  for (let i = 1; i < nb; i++) if (vols[i] > vols[pocIdx]) pocIdx = i;

  // Value area 70 %, expandera från POC.
  const target = totalVol * 0.7;
  let acc = vols[pocIdx];
  let lo = pocIdx;
  let hi = pocIdx;
  while (acc < target && (lo > 0 || hi < nb - 1)) {
    const upVol = hi < nb - 1 ? vols[hi + 1] : -1;
    const downVol = lo > 0 ? vols[lo - 1] : -1;
    if (upVol >= downVol) {
      hi += 1;
      acc += vols[hi];
    } else {
      lo -= 1;
      acc += vols[lo];
    }
  }

  const outBins = vols.map((vol, i) => ({ price: round2(min + (i + 0.5) * width), vol }));
  return {
    bins: outBins,
    poc: round2(min + (pocIdx + 0.5) * width),
    vah: round2(min + (hi + 1) * width),
    val: round2(min + lo * width),
  };
}

/* ------------------------------------------------------------------ */
/* Trade-idéer                                                         */
/* ------------------------------------------------------------------ */

/**
 * Trade-idéer framför starka väggar.
 *   Long:  entry = vägg + 0.05 %, sl = längst bort av vägg - 0.15 % och
 *          entry - max(0.30 %, 0.9 x ATR), tp1 = närmaste mål över - 0.05 %.
 *   Short: spegelvänt.
 * Minsta SL-avstånd hindrar 0,2 %-stoppar som en 5m-wick tar; R:R räknas på
 * de avrundade priserna. Bara förslag med rr >= 1.5, max 2 totalt.
 * kind = 'studs' (studs mot väggen, TP bortom den).
 *
 * @param {number} price
 * @param {Array} walls TrackedWall[]
 * @param {{above:Array,below:Array}} liq
 * @param {{minRR?:number,max?:number,maxWallDistPct?:number,atrPct?:number,
 *          market?:{atrPct?:number},entryOffsetPct?:number,slOffsetPct?:number,
 *          tpOffsetPct?:number}} [opts]
 * @returns {Array<{kind:'studs',dir:'long'|'short',label:string,entry:number,sl:number,tp1:number,tp2:number,rr:number,reason:string}>}
 */
export function setupIdeas(price, walls = [], liq = null, opts = {}) {
  const minRR = isNum(opts.minRR) ? opts.minRR : 1.5;
  const maxIdeas = isNum(opts.max) ? opts.max : 2;
  const maxWallDistPct = isNum(opts.maxWallDistPct) ? opts.maxWallDistPct : 0.03;
  const entryOff = isNum(opts.entryOffsetPct) ? opts.entryOffsetPct : 0.0005;
  const slOff = isNum(opts.slOffsetPct) ? opts.slOffsetPct : 0.0015;
  const tpOff = isNum(opts.tpOffsetPct) ? opts.tpOffsetPct : 0.0005;
  const atrPct = isNum(opts.atrPct) ? opts.atrPct : isNum(opts.market?.atrPct) ? opts.market.atrPct : 0;
  // Minsta SL-avstånd i procent: 0,30 % eller 0,9 x ATR (ATR saknas -> 0,30 %).
  const minSlPct = Math.max(0.003, 0.009 * atrPct);

  if (!isNum(price) || price <= 0) return [];

  const live = (Array.isArray(walls) ? walls : []).filter(
    (w) => w && isNum(w.price) && isNum(w.usd) && w.status !== 'dragen' && w.usd > 0,
  );
  const clustersAbove = topClusters(liq?.above || [], 12, 0.0025);
  const clustersBelow = topClusters(liq?.below || [], 12, 0.0025);

  const ideas = [];

  // ---- Long framför bid-vägg ----
  const bidWalls = live
    .filter((w) => w.side === 'bid' && w.price < price && (price - w.price) / price <= maxWallDistPct)
    .sort((a, b) => b.usd * (b.mult || 1) - a.usd * (a.mult || 1));

  for (const wall of bidWalls) {
    const entry = wall.price * (1 + entryOff);
    if (!(entry < price)) continue;
    const sl = wall.price * (1 - slOff);

    // Mål över entry: närmaste ask-vägg eller short-kluster.
    const targets = [
      ...live.filter((w) => w.side === 'ask' && w.price > entry).map((w) => ({ price: w.price, usd: w.usd, kind: 'vägg' })),
      ...clustersAbove.filter((z) => z.price > entry).map((z) => ({ price: z.price, usd: z.usd, kind: 'kluster' })),
    ].sort((a, b) => a.price - b.price);

    if (targets.length === 0) continue;
    const tp1 = round1(targets[0].price * (1 - tpOff));
    const t2 = targets.find((t) => t.price * (1 - tpOff) > tp1 * 1.0005);
    const tp2 = t2 ? round1(t2.price * (1 - tpOff)) : round1(tp1 + (tp1 - entry));
    const e = round1(entry);
    // Större av (strax bakom väggen) och (entry - minsta SL-avstånd).
    const s = round1(Math.min(sl, e * (1 - minSlPct)));
    const risk = e - s;
    if (!(risk > 0)) continue;
    const rr = round2((tp1 - e) / risk);
    if (rr < minRR) continue;

    ideas.push({
      kind: 'studs',
      dir: 'long',
      label: 'KÖP mot köpvägg',
      entry: e,
      sl: s,
      tp1,
      tp2,
      rr,
      reason: `${wall.topEx ? wall.topEx.toUpperCase() + ' ' : ''}köpvägg ${fmtUsd(wall.usd)} på ${fmtPrice(wall.price)} · mål ${targets[0].kind} ${fmtPrice(targets[0].price)} (${fmtUsd(targets[0].usd)})`,
    });
  }

  // ---- Short framför ask-vägg ----
  const askWalls = live
    .filter((w) => w.side === 'ask' && w.price > price && (w.price - price) / price <= maxWallDistPct)
    .sort((a, b) => b.usd * (b.mult || 1) - a.usd * (a.mult || 1));

  for (const wall of askWalls) {
    const entry = wall.price * (1 - entryOff);
    if (!(entry > price)) continue;
    const sl = wall.price * (1 + slOff);

    const targets = [
      ...live.filter((w) => w.side === 'bid' && w.price < entry).map((w) => ({ price: w.price, usd: w.usd, kind: 'vägg' })),
      ...clustersBelow.filter((z) => z.price < entry).map((z) => ({ price: z.price, usd: z.usd, kind: 'kluster' })),
    ].sort((a, b) => b.price - a.price);

    if (targets.length === 0) continue;
    const tp1 = round1(targets[0].price * (1 + tpOff));
    const t2 = targets.find((t) => t.price * (1 + tpOff) < tp1 * 0.9995);
    const tp2 = t2 ? round1(t2.price * (1 + tpOff)) : round1(tp1 - (entry - tp1));
    const e = round1(entry);
    // Större av (strax bakom väggen) och (entry + minsta SL-avstånd).
    const s = round1(Math.max(sl, e * (1 + minSlPct)));
    const risk = s - e;
    if (!(risk > 0)) continue;
    const rr = round2((e - tp1) / risk);
    if (rr < minRR) continue;

    ideas.push({
      kind: 'studs',
      dir: 'short',
      label: 'SÄLJ mot säljvägg',
      entry: e,
      sl: s,
      tp1,
      tp2,
      rr,
      reason: `${wall.topEx ? wall.topEx.toUpperCase() + ' ' : ''}säljvägg ${fmtUsd(wall.usd)} på ${fmtPrice(wall.price)} · mål ${targets[0].kind} ${fmtPrice(targets[0].price)} (${fmtUsd(targets[0].usd)})`,
    });
  }

  // Välj först bästa förslag per riktning, fyll sedan på med näst bästa rr.
  // Hoppa över förslag vars entry ligger inom 0.25 % av ett redan valt förslag
  // i samma riktning (samma väggklunga).
  ideas.sort((a, b) => b.rr - a.rr);
  const chosen = [];
  for (const dir of ['long', 'short']) {
    const c = ideas.find((i) => i.dir === dir);
    if (c) chosen.push(c);
  }
  for (const c of ideas) {
    if (chosen.length >= maxIdeas) break;
    if (chosen.includes(c)) continue;
    if (chosen.some((x) => x.dir === c.dir && Math.abs(x.entry - c.entry) / x.entry <= 0.0025)) continue;
    chosen.push(c);
  }
  return chosen.slice(0, Math.max(0, maxIdeas));
}

/* ------------------------------------------------------------------ */
/* Trade-idéer mot målet (gå med priset, kliv av före målet)           */
/* ------------------------------------------------------------------ */

/**
 * Trade-idéer som går MED priset mot ett mål (vägg eller likvidationszon) och
 * tar vinsten strax innan målet nås. Motsatsen till setupIdeas, som tradar en
 * studs mot väggen: här vill användaren komma in nu och vara ute innan priset
 * når väggen/zonen (t.ex. pris 46 000, köpvägg 45 900 -> short med TP 45 923).
 *
 *   entry = price (avrundad till 0.1)
 *   buffert = max(0.05 % av priset, 0.1 x ATR)
 *   tp1 = mål ∓ buffert   -> ligger alltid FÖRE målet
 *   tp2 = mål ∓ 0.02 %    -> närmare målet
 *   sl  = entry ∓ max(0.6 x |tp1 - entry|, 0.6 x ATR, minsta SL-avstånd), där
 *         minsta SL-avstånd = max(0.30 %, 0.9 x ATR). Ligger en motsatt vägg
 *         på stopsidan används det STÖRRE avståndet av (strax bakom väggen
 *         + 0.05 %) och minsta SL-avstånd – stoppen ska aldrig bli så tight att
 *         en 5m-wick tar den.
 *
 * Bara mål 0.15–2.5 % bort och rr >= 1.2. Riktningen med högst score först,
 * max 2 förslag. kind = 'mot-mål'.
 *
 * @param {number} price
 * @param {{up:Object|null,down:Object|null,upScore?:number,downScore?:number}} wf whichFirst-resultat
 * @param {Array} walls TrackedWall[]
 * @param {{above:Array,below:Array}} liq LiqModel
 * @param {{atrPct?:number}|null} ms marketState-resultat (får vara null)
 * @param {{minRR?:number,max?:number,minDistPct?:number,maxDistPct?:number,
 *          bufferMinPct?:number,atrBufferFactor?:number,tp2OffsetPct?:number,
 *          slRiskFactor?:number,slWallPadPct?:number,minWallGapPct?:number}} [opts]
 * @returns {Array<{kind:'mot-mål',dir:'long'|'short',label:string,entry:number,sl:number,
 *          tp1:number,tp2:number,rr:number,reason:string}>}
 */
export function towardTargetIdeas(price, wf, walls = [], liq = null, ms = null, opts = {}) {
  const minRR = isNum(opts.minRR) ? opts.minRR : 1.2;
  const maxIdeas = isNum(opts.max) ? opts.max : 2;
  const minDistPct = isNum(opts.minDistPct) ? opts.minDistPct : 0.0015;
  const maxDistPct = isNum(opts.maxDistPct) ? opts.maxDistPct : 0.025;
  const bufferMinPct = isNum(opts.bufferMinPct) ? opts.bufferMinPct : 0.0005;
  const atrBufferFactor = isNum(opts.atrBufferFactor) ? opts.atrBufferFactor : 0.1;
  const tp2OffsetPct = isNum(opts.tp2OffsetPct) ? opts.tp2OffsetPct : 0.0002;
  const slRiskFactor = isNum(opts.slRiskFactor) ? opts.slRiskFactor : 0.6;
  const slWallPadPct = isNum(opts.slWallPadPct) ? opts.slWallPadPct : 0.0005;
  const minWallGapPct = isNum(opts.minWallGapPct) ? opts.minWallGapPct : 0.0005;

  if (!isNum(price) || price <= 0 || !wf) return [];

  const atrUsd = (isNum(ms?.atrPct) ? ms.atrPct / 100 : 0) * price;
  const buffer = Math.max(bufferMinPct * price, atrBufferFactor * atrUsd);
  const entry = round1(price);
  // Minsta SL-avstånd: 0,30 % eller 0,9 x ATR (ATR saknas -> 0,30 %).
  const minSlUsd = Math.max(0.003 * price, 0.009 * (isNum(ms?.atrPct) ? ms.atrPct : 0) * price);

  const live = (Array.isArray(walls) ? walls : []).filter(
    (w) => w && isNum(w.price) && w.usd > 0 && w.status !== 'dragen',
  );

  // Färsk storlek på likvidationsmålet (wf kan vara några sekunder gammalt).
  const freshClusterUsd = (target) => {
    let best = null;
    for (const z of topClusters(liq?.above || [], 20, 0.0025)) {
      if (!isNum(z.price)) continue;
      if (!best || Math.abs(z.price - target) < Math.abs(best.price - target)) best = z;
    }
    for (const z of topClusters(liq?.below || [], 20, 0.0025)) {
      if (!isNum(z.price)) continue;
      if (!best || Math.abs(z.price - target) < Math.abs(best.price - target)) best = z;
    }
    return best && Math.abs(best.price - target) / target <= 0.005 ? best.usd : null;
  };

  const sides = [
    { t: wf.up, dir: 'long', score: isNum(wf.upScore) ? wf.upScore : 50 },
    { t: wf.down, dir: 'short', score: isNum(wf.downScore) ? wf.downScore : 50 },
  ].filter((s) => s.t && isNum(s.t.price) && s.t.price > 0);

  const ideas = [];
  for (const { t, dir, score } of sides) {
    const distPct = Math.abs(t.price - price) / price;
    if (distPct < minDistPct || distPct > maxDistPct) continue;

    const sign = dir === 'long' ? 1 : -1; // +1: mål över priset, -1: under
    const tp1 = round1(t.price - sign * buffer);
    const tp2 = round1(t.price - sign * t.price * tp2OffsetPct);

    // TP måste ligga före målet och på rätt sida entry.
    if (dir === 'long' ? !(tp1 > entry && tp1 < t.price) : !(tp1 < entry && tp1 > t.price)) continue;
    if (dir === 'long' ? !(tp2 > tp1 && tp2 <= t.price) : !(tp2 < tp1 && tp2 >= t.price)) continue;

    const risk = Math.max(slRiskFactor * Math.abs(tp1 - entry), slRiskFactor * atrUsd, minSlUsd);
    if (!(risk > 0)) continue;
    let sl = round1(entry - sign * risk);

    // SL får aldrig ligga bortom närmaste aktiva motsatta vägg: då placeras den
    // precis bortom väggen (+ 0.05 %) i stället.
    const oppSide = dir === 'long' ? 'bid' : 'ask';
    let opp = null;
    for (const w of live) {
      if (w.side !== oppSide) continue;
      if (dir === 'long' ? !(w.price < entry) : !(w.price > entry)) continue;
      if (Math.abs(w.price - entry) / entry < minWallGapPct) continue; // för nära = brus
      if (!opp || Math.abs(w.price - entry) < Math.abs(opp.price - entry)) opp = w;
    }
    if (opp) {
      // SL ligger på motsatt sida om entry jämfört med målet: long -> under väggen.
      // Välj det STÖRRE avståndet: strax bakom väggen eller minsta SL-avstånd.
      const wallSl = round1(opp.price * (1 - sign * slWallPadPct));
      sl = dir === 'long' ? Math.min(sl, wallSl) : Math.max(sl, wallSl);
    }

    const riskUsd = Math.abs(entry - sl);
    const reward = Math.abs(tp1 - entry);
    if (!(riskUsd > 0) || !(reward > 0)) continue;
    if (dir === 'long' ? !(sl < entry) : !(sl > entry)) continue;

    const rr = round2(reward / riskUsd);
    if (!(rr >= minRR)) continue;

    // t.side kommer från whichFirst ('bid'/'ask'); falla tillbaka på riktningen.
    const isBid = t.side === 'bid' || (!t.side && dir === 'short');
    const what = t.kind === 'vägg' ? (isBid ? 'köpvägg' : 'säljvägg') : 'likv.zon';
    const usd =
      t.kind === 'likvidation' ? freshClusterUsd(t.price) ?? t.usd : t.usd;

    ideas.push({
      kind: 'mot-mål',
      dir,
      label: `${dir === 'long' ? 'KÖP' : 'SÄLJ'} mot ${what} ${fmtPrice(t.price)}`,
      entry,
      sl,
      tp1,
      tp2,
      rr,
      reason: `Mål ${what} ${fmtUsd(usd)} på ${fmtPrice(t.price)}, ${(distPct * 100).toFixed(2)} % bort · mål 1 före målet (buffert ${Math.round(buffer)} USD)`,
      _score: score,
    });
  }

  ideas.sort((a, b) => b._score - a._score);
  return ideas.slice(0, Math.max(0, maxIdeas)).map(({ _score, ...idea }) => idea);
}

/* ------------------------------------------------------------------ */
/* Marknadsläge                                                        */
/* ------------------------------------------------------------------ */

/**
 * Trend från EMA20/EMA50 på stängningspriser, OI-förändring 1 h / 24 h samt
 * ATR(14) i procent av senaste close.
 *
 * @param {Array<{time:number,high:number,low:number,close:number}>} candles stigande
 * @param {Array<{time:number,oiUsd:number}>} oiHistory stigande
 * @returns {{trend:'BULLISH'|'BEARISH'|'NEUTRAL',oiChange1hPct:number,oiChange24hPct:number,atrPct:number}}
 */
export function marketState(candles, oiHistory) {
  const cs = (Array.isArray(candles) ? candles : [])
    .filter((c) => c && isNum(c.time) && isNum(c.close))
    .slice()
    .sort((a, b) => a.time - b.time);

  // oiChange1hPct/oiChange24hPct är null när OI-historiken inte täcker fönstret
  // (OKX ger bara 100 punkter; på 5m räcker det ~8 h, inte 24 h).
  const out = { trend: 'NEUTRAL', oiChange1hPct: null, oiChange24hPct: null, atrPct: 0 };
  if (cs.length === 0) return out;

  const closes = cs.map((c) => c.close);
  const last = closes[closes.length - 1];

  // Trend
  if (closes.length >= 50) {
    const e20 = ema(closes, 20);
    const e50 = ema(closes, 50);
    const a = e20[e20.length - 1];
    const b = e50[e50.length - 1];
    if (isNum(a) && isNum(b)) {
      const diff = (a - b) / b;
      if (diff > 0.0005 && last > b) out.trend = 'BULLISH';
      else if (diff < -0.0005 && last < b) out.trend = 'BEARISH';
      else out.trend = 'NEUTRAL';
    }
  } else if (closes.length >= 21) {
    const e20 = ema(closes, 20);
    const a = e20[e20.length - 1];
    if (isNum(a)) out.trend = last > a ? 'BULLISH' : 'BEARISH';
  }

  // OI-förändring
  const oi = (Array.isArray(oiHistory) ? oiHistory : [])
    .filter((p) => p && isNum(p.time) && isNum(p.oiUsd) && p.oiUsd > 0)
    .slice()
    .sort((a, b) => a.time - b.time);

  if (oi.length >= 2) {
    const lastPoint = oi[oi.length - 1];
    const span = lastPoint.time - oi[0].time;
    const changeSince = (seconds) => {
      if (span < seconds * 0.98) return null; // historiken räcker inte
      const target = lastPoint.time - seconds;
      let ref = null;
      for (const p of oi) {
        if (p.time <= target) ref = p;
        else break;
      }
      if (!ref || !(ref.oiUsd > 0) || ref === lastPoint) return null;
      return round2(((lastPoint.oiUsd - ref.oiUsd) / ref.oiUsd) * 100);
    };
    out.oiChange1hPct = changeSince(3600);
    out.oiChange24hPct = changeSince(86400);
  }

  // ATR(14) i procent
  if (cs.length >= 2) {
    const period = Math.min(14, cs.length - 1);
    const trs = [];
    for (let i = cs.length - period; i < cs.length; i++) {
      const c = cs[i];
      const prevClose = cs[i - 1]?.close;
      if (!isNum(c.high) || !isNum(c.low)) continue;
      const tr = isNum(prevClose)
        ? Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose))
        : c.high - c.low;
      trs.push(tr);
    }
    if (trs.length && last > 0) {
      const atr = trs.reduce((s, v) => s + v, 0) / trs.length;
      out.atrPct = round2((atr / last) * 100);
    }
  }

  return out;
}

/* ================================================================== */
/* Beslutslagret (SPEC 2, del A)                                      */
/*                                                                    */
/* Alla strängar som lämnar dessa funktioner är svenska med            */
/* decimalkomma och vanligt mellanslag som tusentalsavgränsare.        */
/* Inga DOM-, nät- eller lagringsanrop.                                */
/* ================================================================== */

/* ------------------------------------------------------------------ */
/* Svensk formatering                                                  */
/* ------------------------------------------------------------------ */

/** "45950" -> "45 950" */
function svGroup(intStr) {
  return String(intStr).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

/** 62 -> "62", 0.2 -> "0,2", 45950 -> "45 950" */
function svNum(v, dec = 0) {
  if (!isNum(v)) return '–';
  const d = Math.max(0, Math.min(6, Math.floor(dec) || 0));
  const fixed = Math.abs(v).toFixed(d);
  const [int, frac] = fixed.split('.');
  return `${v < 0 ? '-' : ''}${svGroup(int)}${frac ? ',' + frac : ''}`;
}

/** 62 -> "62 %", 0.18 -> "0,2 %" */
function svPct(v, dec = 0) {
  return `${svNum(v, dec)} %`;
}

/**
 * Avstånd i procent: två decimaler under 1 % (0,15 %), annars en (1,6 %).
 * Används för alla "… bort"-strängar i Brief.
 */
function svDistPct(v) {
  if (!isNum(v)) return '– %';
  return svPct(v, Math.abs(v) < 1 ? 2 : 1);
}

/** Pris: heltal när det går, annars en decimal med komma. */
function svPrice(p) {
  if (!isNum(p)) return '–';
  const r = Math.round(p * 10) / 10;
  return svNum(r, Math.abs(r - Math.round(r)) < 1e-9 ? 0 : 1);
}

/** 5_000_000 -> "$5,0M", 12_400_000 -> "$12,4M", -1_200_000 -> "-$1,2M". */
function svUsd(usd) {
  if (!isNum(usd)) return '$–';
  const sign = usd < 0 ? '-' : '';
  const a = Math.abs(usd);
  if (a >= 1e9) return `${sign}$${svNum(a / 1e9, 1)}B`;
  if (a >= 1e6) return `${sign}$${svNum(a / 1e6, 1)}M`;
  if (a >= 1e3) return `${sign}$${svNum(Math.round(a / 1e3))}K`;
  return `${sign}$${svNum(Math.round(a))}`;
}

/** Rättar decimalpunkt till komma i strängar som kommer utifrån (t.ex. kandidat-label). */
function svText(s) {
  return String(s ?? '').replace(/(\d)\.(\d)/g, '$1,$2');
}

/** Engelska riktningsord i etiketter utifrån -> svenska (LONG -> KÖP, SHORT -> SÄLJ, LIMIT -> LIMITORDER). */
function svLabel(s) {
  return String(s ?? '')
    .replace(/\bLIMIT\b/gi, 'LIMITORDER')
    .replace(/\bLONG\b/gi, 'KÖP')
    .replace(/\bSHORT\b/gi, 'SÄLJ');
}

/** "5m" / "15m" utifrån tfSec. */
function svTf(tfSec) {
  if (!isNum(tfSec) || tfSec <= 0) return '5m';
  if (tfSec === 60) return '1m';
  if (tfSec === 300) return '5m';
  if (tfSec === 900) return '15m';
  if (tfSec === 3600) return '1h';
  if (tfSec === 14400) return '4h';
  return `${Math.max(1, Math.round(tfSec / 60))}m`;
}

const clampNum = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Candle-lista städad och stigande. */
function cleanCandles(candles) {
  return (Array.isArray(candles) ? candles : [])
    .filter((c) => c && isNum(c.time) && isNum(c.close))
    .slice()
    .sort((a, b) => a.time - b.time);
}

/** Pris ur input eller sista candle. */
function priceOf(input, cs) {
  if (isNum(input?.price) && input.price > 0) return input.price;
  const last = cs[cs.length - 1];
  return last && isNum(last.close) ? last.close : NaN;
}

/* ------------------------------------------------------------------ */
/* 1. Orderboksbalans                                                  */
/* ------------------------------------------------------------------ */

/**
 * Summerar notional på båda sidor inom ±bandPct % från mid.
 * imbalance = (bidUsd-askUsd)/(bidUsd+askUsd), -1..1, + = köparna tyngre.
 *
 * @param {{mid?:number,bids?:Array,asks?:Array}|null} book MergedBook
 * @param {number} [bandPct=0.5] band i procent (0.5 = ±0,5 %)
 * @returns {{bandPct:number,bidUsd:number,askUsd:number,imbalance:number}}
 */
export function bookStats(book, bandPct = 0.5) {
  const band = isNum(bandPct) && bandPct >= 0 ? bandPct : 0.5;
  const out = { bandPct: band, bidUsd: 0, askUsd: 0, imbalance: 0 };
  const mid = bookMid(book);
  if (!isNum(mid) || mid <= 0) return out;

  const lim = (band / 100) * mid;
  for (const l of book.bids || []) {
    if (l && isNum(l.price) && isNum(l.usd) && l.usd > 0 && Math.abs(l.price - mid) <= lim) out.bidUsd += l.usd;
  }
  for (const l of book.asks || []) {
    if (l && isNum(l.price) && isNum(l.usd) && l.usd > 0 && Math.abs(l.price - mid) <= lim) out.askUsd += l.usd;
  }

  const total = out.bidUsd + out.askUsd;
  out.imbalance = total > 0 ? clampNum((out.bidUsd - out.askUsd) / total, -1, 1) : 0;
  return out;
}

/* ------------------------------------------------------------------ */
/* 2. Whaleflöde                                                       */
/* ------------------------------------------------------------------ */

/**
 * Håller stora trades (whale) i minnet och räknar nettoflöde i ett tidsfönster.
 * Ingen lagring utanför modulen; listan kapas så minnet inte växer.
 *
 * @param {{maxTrades?:number}} [opts]
 * @returns {{push:(trade:Object)=>void, stats:(windowMs?:number)=>{buyUsd:number,sellUsd:number,netUsd:number,netRatio:number,count:number}}}
 */
export function createFlowTracker(opts = {}) {
  const maxTrades = isNum(opts.maxTrades) && opts.maxTrades > 0 ? Math.floor(opts.maxTrades) : 5000;
  let trades = [];

  function push(trade) {
    if (!trade || !isNum(trade.usd) || trade.usd <= 0) return;
    const side = trade.side === 'buy' ? 'buy' : trade.side === 'sell' ? 'sell' : null;
    if (!side) return;
    trades.push({ ts: isNum(trade.ts) ? trade.ts : Date.now(), side, usd: trade.usd });
    if (trades.length > maxTrades) trades = trades.slice(-maxTrades);
    // Kasta allt äldre än en timme räknat från senaste trade.
    if (trades.length > 200) {
      const newest = trades[trades.length - 1].ts;
      const cut = newest - 3_600_000;
      if (trades[0].ts < cut) trades = trades.filter((t) => t.ts >= cut);
    }
  }

  function stats(windowMs = 900_000) {
    const win = isNum(windowMs) && windowMs > 0 ? windowMs : 900_000;
    const out = { buyUsd: 0, sellUsd: 0, netUsd: 0, netRatio: 0, count: 0 };
    if (trades.length === 0) return out;
    // Fönstret ankras i senaste trade, så gamla buffrar inte ger falskt nollflöde.
    const anchor = trades[trades.length - 1].ts;
    const from = anchor - win;
    for (const t of trades) {
      if (t.ts < from || t.ts > anchor) continue;
      if (t.side === 'buy') out.buyUsd += t.usd;
      else out.sellUsd += t.usd;
      out.count += 1;
    }
    out.netUsd = out.buyUsd - out.sellUsd;
    const total = out.buyUsd + out.sellUsd;
    out.netRatio = total > 0 ? clampNum(out.netUsd / total, -1, 1) : 0;
    return out;
  }

  return { push, stats };
}

/* ------------------------------------------------------------------ */
/* 2b. Vem köper? Valar, institutioner och retail                      */
/* ------------------------------------------------------------------ */

/**
 * Delar upp orderboken i tre grupper och räknar köp- mot säljsida.
 *
 * Klassningen är en heuristik, inte en identifikation av enskilda aktörer:
 *  - Institutioner: stor order (>= 250k USD) som stått kvar minst 90 s,
 *    alltså inte en tillfällig wall som dras.
 *  - Valar: stor order (>= 400k USD) som inte är gammal nog att kallas uthållig.
 *  - Retail: resten, det vill säga de många små ordrarna.
 * Avståndet mäts inom 1,5 % av midpriset.
 *
 * @param {{price?:number,book?:object,walls?:Array,flow?:object,
 *          biasDir?:'upp'|'ner'|'neutral',pUp?:number,pDown?:number}} [input]
 * @returns {{rows:Array,verdict:object,sizing:object,factors:Array,note:string}}
 */
export function participants(input = {}) {
  const inp = input && typeof input === 'object' ? input : {};
  const bidSide = Array.isArray(inp.book?.bids) ? inp.book.bids : [];
  const askSide = Array.isArray(inp.book?.asks) ? inp.book.asks : [];
  const price = isNum(inp.price) && inp.price > 0
    ? inp.price
    : isNum(inp.book?.mid) && inp.book.mid > 0
      ? inp.book.mid
      : null;

  const empty = () => ({
    rows: [
      { key: 'inst', label: 'Institutioner', buy: 0, sell: 0, net: 0, ratio: 0, count: 0, share: 0, maxUsd: 0 },
      { key: 'val', label: 'Valar', buy: 0, sell: 0, net: 0, ratio: 0, count: 0, share: 0, maxUsd: 0 },
      { key: 'retail', label: 'Retail', buy: 0, sell: 0, net: 0, ratio: 0, count: 0, share: 0, maxUsd: 0 },
    ],
    verdict: { dir: 'delat', text: 'Orderboken är ännu inte inläst.', bigRatio: 0 },
    sizing: { action: 'behåll', dir: 'flat', score: 0, text: 'Avvakta – underlaget är för tunt.' },
    factors: [],
    note: 'ESTIMAT: grupperna räknas från ordrar i boken, inte från kända konton.',
  });
  if (price == null || (!bidSide.length && !askSide.length)) return empty();

  const bandPct = 1.5;
  const band = (bandPct / 100) * price;

  // Koppla en boknivå till en spårad vägg (samma pris) för att få ålder/status.
  const tracked = (Array.isArray(inp.walls) ? inp.walls : []).filter(
    (w) => w && isNum(w.price) && isNum(w.usd) && w.usd > 0,
  );
  const wallAt = (p) => {
    let best = null;
    for (const w of tracked) {
      const d = Math.abs(w.price - p);
      if (d / price > 0.0006) continue;
      if (!best || d < Math.abs(best.price - p)) best = w;
    }
    return best;
  };

  const cls = {
    inst: { buy: 0, sell: 0, count: 0, maxUsd: 0 },
    val: { buy: 0, sell: 0, count: 0, maxUsd: 0 },
    retail: { buy: 0, sell: 0, count: 0, maxUsd: 0 },
  };

  const eat = (levels, side) => {
    for (const l of levels) {
      if (!l || !isNum(l.price) || !isNum(l.usd) || l.usd <= 0) continue;
      if (Math.abs(l.price - price) > band) continue;
      const w = wallAt(l.price);
      const age = w && isNum(w.ageSec) ? w.ageSec : 0;
      if (w && w.status === 'dragen') continue; // fejkade ordrar räknas inte
      const k = age >= 90 && l.usd >= 250_000 ? 'inst' : l.usd >= 400_000 ? 'val' : 'retail';
      cls[k][side] += l.usd;
      cls[k].count += 1;
      cls[k].maxUsd = Math.max(cls[k].maxUsd, l.usd);
    }
  };
  eat(bidSide, 'buy');
  eat(askSide, 'sell');

  const totalUsd = cls.inst.buy + cls.inst.sell + cls.val.buy + cls.val.sell + cls.retail.buy + cls.retail.sell;
  const row = (key, label) => {
    const c = cls[key];
    const tot = c.buy + c.sell;
    const net = c.buy - c.sell;
    return {
      key,
      label,
      buy: Math.round(c.buy),
      sell: Math.round(c.sell),
      net: Math.round(net),
      ratio: tot > 0 ? round2(net / tot) : 0,
      count: c.count,
      share: totalUsd > 0 ? round2(tot / totalUsd) : 0,
      maxUsd: Math.round(c.maxUsd),
    };
  };

  const rows = [row('inst', 'Institutioner'), row('val', 'Valar'), row('retail', 'Retail')];

  /* ---- Samlad dom: de stora aktörerna väger tyngst ---- */
  const bigBuy = cls.inst.buy + cls.val.buy;
  const bigSell = cls.inst.sell + cls.val.sell;
  const bigTotal = bigBuy + bigSell;
  const bigRatio = bigTotal > 0 ? (bigBuy - bigSell) / bigTotal : 0;
  const bigPct = Math.round(Math.abs(bigRatio) * 100);
  const retailRow = rows[2];
  const retailWord = retailRow.ratio > 0.1 ? 'retail köper' : retailRow.ratio < -0.1 ? 'retail säljer' : 'retail tvekar';

  let vDir = 'delat';
  let vText;
  if (bigTotal <= 0) {
    vText = 'Inga stora ordrar i boken just nu – bara retail.';
  } else if (Math.abs(bigRatio) < 0.12) {
    vText = `Valar och institutioner är delade (${bigPct} % övervikt) – ingen tydlig riktning.`;
  } else {
    vDir = bigRatio > 0 ? 'upp' : 'ner';
    vText = `Valar och institutioner ${bigRatio > 0 ? 'köper' : 'säljer'} – ${bigPct} % övervikt, medan ${retailWord}.`;
  }

  /* ---- Positionsguide: dubbla, behåll eller halvera ---- */
  const factors = [];
  if (bigTotal > 0) {
    factors.push({
      key: 'big',
      label: 'Valar + institutioner',
      dir: bigRatio > 0.12 ? 'upp' : bigRatio < -0.12 ? 'ner' : 'flat',
      value: Math.round(bigRatio * 100),
    });
  }
  const flow = inp.flow && typeof inp.flow === 'object' ? inp.flow : null;
  if (flow && isNum(flow.netRatio) && isNum(flow.count) && flow.count >= 20) {
    factors.push({
      key: 'flow',
      label: 'Aggressiva köp/sälj',
      dir: flow.netRatio > 0.1 ? 'upp' : flow.netRatio < -0.1 ? 'ner' : 'flat',
      value: Math.round(flow.netRatio * 100),
    });
  }
  const biasDir = inp.biasDir === 'upp' || inp.biasDir === 'ner' ? inp.biasDir : 'neutral';
  factors.push({ key: 'bias', label: 'Lutning', dir: biasDir === 'upp' ? 'upp' : biasDir === 'ner' ? 'ner' : 'flat', value: null });
  if (isNum(inp.pUp) && isNum(inp.pDown)) {
    const gap = inp.pUp - inp.pDown;
    factors.push({
      key: 'fc',
      label: 'Scenarier',
      dir: gap > 0.06 ? 'upp' : gap < -0.06 ? 'ner' : 'flat',
      value: Math.round(gap * 100),
    });
  }

  const weight = { big: 0.4, flow: 0.2, bias: 0.2, fc: 0.2 };
  let score = 0;
  for (const f of factors) {
    const s = f.dir === 'upp' ? 1 : f.dir === 'ner' ? -1 : 0;
    score += s * (weight[f.key] || 0);
  }
  score = clampNum(score, -1, 1);
  const upN = factors.filter((f) => f.dir === 'upp').length;
  const downN = factors.filter((f) => f.dir === 'ner').length;
  const total = factors.length || 1;

  let action = 'behåll';
  let dir = 'flat';
  if (score >= 0.25) {
    action = 'dubbla';
    dir = 'upp';
  } else if (score <= -0.25) {
    action = 'halvera';
    dir = 'ner';
  }
  const winners = action === 'dubbla' ? upN : action === 'halvera' ? downN : Math.max(upN, downN);
  const sizeText = action === 'dubbla'
    ? `Dubbla baspositionen – ${winners} av ${total} delar pekar upp.`
    : action === 'halvera'
      ? `Halvera baspositionen – ${winners} av ${total} delar pekar ner.`
      : `Behåll som den är – delarna pekar åt olika håll (${upN} upp, ${downN} ner).`;

  return {
    rows,
    verdict: { dir: vDir, text: vText, bigRatio: round2(bigRatio), bigPct },
    sizing: {
      action,
      dir,
      score: round2(score),
      text: sizeText,
      upN,
      downN,
      total,
      // Gäller en lång basposition; är man kort gör man tvärtom.
      note: 'Utgår från att du är lång. Är du kort gör du tvärtom.',
    },
    factors,
    note: `ESTIMAT: grupperna räknas från ordrar inom ${bandPct.toFixed(1).replace('.', ',')} % av priset – institutioner = stor order som stått kvar minst 90 s.`,
  };
}

/* ------------------------------------------------------------------ */
/* 2c. Larm för positionsväxling                                       */
/* ------------------------------------------------------------------ */

/**
 * Håller reda på om positionsguiden byter läge, med två skydd mot fladder:
 *  - bekräftelse: det nya läget måste hålla i `confirmMs` innan det larmas
 *  - karens: minst `cooldownMs` mellan två larm
 * "behåll" uppdaterar läget men larmar aldrig – bara DUBBLA och HALVERA hörs.
 *
 * @param {{last?:string|null,at?:number,cand?:string|null,candAt?:number}} state
 * @param {string} action 'dubbla' | 'behal' | 'halvera' (accepterar 'behåll')
 * @param {number} now
 * @param {{confirmMs?:number,cooldownMs?:number}} [opts]
 * @returns {{state:object,event:object|null}}
 */
export function sizingEvent(state, action, now, opts = {}) {
  const confirmMs = isNum(opts.confirmMs) && opts.confirmMs >= 0 ? opts.confirmMs : 60_000;
  const cooldownMs = isNum(opts.cooldownMs) && opts.cooldownMs >= 0 ? opts.cooldownMs : 180_000;
  const act = action === 'dubbla' ? 'dubbla' : action === 'halvera' ? 'halvera' : 'behal';
  const t = isNum(now) ? now : Date.now();
  const cur = state && typeof state === 'object' ? state : {};
  const last = typeof cur.last === 'string' ? cur.last : null;
  const at = isNum(cur.at) ? cur.at : 0;
  // Karensen räknas från senaste larm, inte från senaste lägesbytet. Annars
  // skulle första larmet blockeras bara för att sidan nyss laddats.
  const evtAt = isNum(cur.evtAt) ? cur.evtAt : 0;

  // Första gången: lås läget utan att larma, men räkna karensen som passerad
  // så att ett verkligt skifte strax efter sidladdning hörs direkt.
  if (last == null) return { state: { last: act, at: t, evtAt: t - cooldownMs, cand: null, candAt: 0 }, event: null };

  if (act === last) return { state: { last, at, evtAt, cand: null, candAt: 0 }, event: null };

  const cand = typeof cur.cand === 'string' ? cur.cand : null;
  if (cand !== act) {
    return { state: { last, at, evtAt, cand: act, candAt: t }, event: null };
  }

  const heldFor = t - (isNum(cur.candAt) ? cur.candAt : t);
  if (heldFor < confirmMs) return { state: { last, at, evtAt, cand: act, candAt: cur.candAt }, event: null };
  if (t - evtAt < cooldownMs) return { state: { last, at, evtAt, cand: act, candAt: cur.candAt }, event: null };

  const event = {
    from: last,
    to: act,
    at: t,
    // Bara de två aktiva lägena hörs.
    loud: act === 'dubbla' || act === 'halvera',
  };
  return { state: { last: act, at: t, evtAt: t, cand: null, candAt: 0 }, event };
}

/* ------------------------------------------------------------------ */
/* 3. Konfluens                                                        */
/* ------------------------------------------------------------------ */

/** Nivåer (väggar, likvidationskluster, POC) med attraktionsvikt. */
function collectLevels(price, walls, liq, profile) {
  const ups = [];
  const downs = [];
  const add = (lvl) => {
    if (!isNum(lvl.price) || lvl.price <= 0 || !isNum(lvl.usd) || lvl.usd <= 0) return;
    (lvl.price > price ? ups : downs).push(lvl);
  };

  for (const w of Array.isArray(walls) ? walls : []) {
    if (!w || !isNum(w.price) || !isNum(w.usd) || w.usd <= 0) continue;
    add({
      price: w.price,
      usd: w.usd,
      kind: 'Vägg',
      // Dragna väggar är fejk – de väger mycket mindre i attraktionen.
      weight: w.status === 'dragen' ? 0.25 : 1.0,
      ex: w.topEx ?? null,
      status: w.status ?? 'aktiv',
    });
  }

  const liqWeight = liq?.sourceHint === 'svag' ? 0.35 : 0.6;
  for (const z of topClusters(liq?.above || [], 24, 0.0025)) {
    add({ price: z.price, usd: z.usd, kind: 'Likv.', weight: liqWeight, ex: null, status: 'aktiv', side: 'short' });
  }
  for (const z of topClusters(liq?.below || [], 24, 0.0025)) {
    add({ price: z.price, usd: z.usd, kind: 'Likv.', weight: liqWeight, ex: null, status: 'aktiv', side: 'long' });
  }

  const poc = profile?.poc;
  if (isNum(poc) && poc > 0) {
    const usd = pocUsdProxy(profile, [...ups, ...downs].map((l) => l.usd));
    if (usd > 0) add({ price: poc, usd, kind: 'POC', weight: 0.3, ex: null, status: 'aktiv' });
  }

  return { ups, downs };
}

/**
 * POC saknar USD i volymprofilen (bara volym i BTC per bin). Att räkna om
 * binvolymen till USD ger tiotals miljoner och skulle dränka alla väggar, så
 * POC får i stället en svag proxy: halva mediannivån bland väggar och zoner.
 * Tillsammans med vikten 0,3 blir POC en svag magnet, aldrig dominant.
 */
function pocUsdProxy(profile, refUsds) {
  if (!profile || !isNum(profile.poc)) return 0;
  const refs = (Array.isArray(refUsds) ? refUsds : []).filter((u) => isNum(u) && u > 0);
  const med = refs.length ? median(refs) : 1_000_000;
  return med * 0.5;
}

const CHIP_WEIGHTS = { Trend: 1.0, Orderbok: 1.0, Valflöde: 1.0, Väggar: 0.8, Likvidation: 0.8 };

function flatChips(detail = 'Data saknas') {
  return [
    { key: 'trend', label: 'Trend', dir: 'flat', weight: CHIP_WEIGHTS.Trend, detail },
    { key: 'book', label: 'Orderbok', dir: 'flat', weight: CHIP_WEIGHTS.Orderbok, detail },
    { key: 'flow', label: 'Valflöde', dir: 'flat', weight: CHIP_WEIGHTS.Valflöde, detail },
    { key: 'walls', label: 'Väggar', dir: 'flat', weight: CHIP_WEIGHTS.Väggar, detail },
    { key: 'liq', label: 'Likvidation', dir: 'flat', weight: CHIP_WEIGHTS.Likvidation, detail },
  ];
}

/**
 * Hur många oberoende signaler pekar samma håll?
 * Fem chips i fast ordning: Trend, Orderbok, Whaleflöde, Väggar, Likvidation.
 * score = 100 * Σ(weight*dirSign) / Σ(weight).
 *
 * @param {{candles?:Array,market?:Object,bookStats?:Object,flow?:Object,wf?:Object,
 *          profile?:Object,price?:number,walls?:Array,liq?:Object}} [input]
 * @returns {{score:number,label:'Upp'|'Ner'|'Delad',chips:Array}}
 */
export function confluence(input = {}) {
  const inp = input && typeof input === 'object' ? input : {};
  const cs = cleanCandles(inp.candles);
  const price = priceOf(inp, cs);
  const chips = [];

  /* a) Trend – EMA20 vs EMA50 + pris */
  let dir = 'flat';
  let detail = 'För lite historik för EMA50';
  if (cs.length >= 50 && isNum(price)) {
    const closes = cs.map((c) => c.close);
    const e20 = ema(closes, 20);
    const e50 = ema(closes, 50);
    const a = e20[e20.length - 1];
    const b = e50[e50.length - 1];
    if (isNum(a) && isNum(b)) {
      if (price > a && a > b) {
        dir = 'up';
        detail = 'Pris över EMA20 över EMA50';
      } else if (price < a && a < b) {
        dir = 'down';
        detail = 'Pris under EMA20 under EMA50';
      } else {
        detail = 'EMA20 och EMA50 går ihop';
      }
    }
  }
  chips.push({ key: 'trend', label: 'Trend', dir, weight: CHIP_WEIGHTS.Trend, detail });

  /* b) Orderbok – imbalance */
  dir = 'flat';
  detail = 'Orderbok saknas';
  const bs = inp.bookStats;
  if (bs && isNum(bs.bidUsd) && isNum(bs.askUsd) && bs.bidUsd + bs.askUsd > 0) {
    const imb = isNum(bs.imbalance) ? bs.imbalance : (bs.bidUsd - bs.askUsd) / (bs.bidUsd + bs.askUsd);
    if (imb > 0.1) {
      dir = 'up';
      detail = `Köparna ${svPct(imb * 100)} tyngre`;
    } else if (imb < -0.1) {
      dir = 'down';
      detail = `Säljarna ${svPct(-imb * 100)} tyngre`;
    } else {
      detail = `Jämnt (${svPct(imb * 100, 0)} obalans)`;
    }
  }
  chips.push({ key: 'book', label: 'Orderbok', dir, weight: CHIP_WEIGHTS.Orderbok, detail });

  /* c) Whaleflöde – netRatio */
  dir = 'flat';
  detail = 'För få stora affärer';
  const flow = inp.flow;
  if (flow && isNum(flow.count) && flow.count >= 3 && isNum(flow.netRatio)) {
    if (flow.netRatio > 0.15) {
      dir = 'up';
      detail = `Netto ${svUsd(Math.abs(flow.netUsd || 0))} köp (${flow.count} affärer)`;
    } else if (flow.netRatio < -0.15) {
      dir = 'down';
      detail = `Netto ${svUsd(-Math.abs(flow.netUsd || 0))} sälj (${flow.count} affärer)`;
    } else {
      detail = `Jämnt flöde (${flow.count} affärer)`;
    }
  }
  chips.push({ key: 'flow', label: 'Valflöde', dir, weight: CHIP_WEIGHTS.Valflöde, detail });

  /* d) Väggar – närmaste aktiva köp- vs säljvägg inom 1 % */
  dir = 'flat';
  detail = 'Inga väggar inom 1 %';
  {
    const live = (Array.isArray(inp.walls) ? inp.walls : []).filter(
      (w) => w && isNum(w.price) && isNum(w.usd) && w.usd > 0 && w.status !== 'dragen',
    );
    const near = 0.01;
    let bid = null;
    let ask = null;
    if (isNum(price) && price > 0) {
      for (const w of live) {
        const d = (w.price - price) / price;
        if (d < 0 && -d <= near && (!bid || w.price > bid.price)) bid = w;
        if (d > 0 && d <= near && (!ask || w.price < ask.price)) ask = w;
      }
      const wf = inp.wf;
      const fromWf = (side, kind) => {
        const t = side === 'up' ? wf?.up : wf?.down;
        if (!t || t.kind !== kind || !isNum(t.price) || !isNum(t.usd)) return null;
        return Math.abs(t.price - price) / price <= near ? t : null;
      };
      if (!bid) bid = fromWf('down', 'vägg');
      if (!ask) ask = fromWf('up', 'vägg');
    }
    if (bid && ask) {
      if (bid.usd > ask.usd) {
        dir = 'up';
        detail = `Köpvägg ${svUsd(bid.usd)} vs säljvägg ${svUsd(ask.usd)}`;
      } else if (ask.usd > bid.usd) {
        dir = 'down';
        detail = `Säljvägg ${svUsd(ask.usd)} vs köpvägg ${svUsd(bid.usd)}`;
      } else {
        detail = 'Jämnstarka väggar inom 1 %';
      }
    } else if (bid) {
      dir = 'up';
      detail = `Endast köpvägg ${svUsd(bid.usd)} inom 1 %`;
    } else if (ask) {
      dir = 'down';
      detail = `Endast säljvägg ${svUsd(ask.usd)} inom 1 %`;
    }
  }
  chips.push({ key: 'walls', label: 'Väggar', dir, weight: CHIP_WEIGHTS.Väggar, detail });

  /* e) Likvidation – mest $ inom 1,5 % ovanför vs under */
  dir = 'flat';
  detail = 'Inga zoner inom 1,5 %';
  {
    const near = 0.015;
    let upUsd = 0;
    let downUsd = 0;
    const hasLiq = inp.liq && (Array.isArray(inp.liq.above) || Array.isArray(inp.liq.below));
    if (hasLiq && isNum(price) && price > 0) {
      for (const z of inp.liq.above || []) {
        if (!z || !isNum(z.price) || !isNum(z.usd)) continue;
        if (z.price > price && (z.price - price) / price <= near) upUsd += z.usd;
      }
      for (const z of inp.liq.below || []) {
        if (!z || !isNum(z.price) || !isNum(z.usd)) continue;
        if (z.price < price && (price - z.price) / price <= near) downUsd += z.usd;
      }
    } else if (inp.wf && isNum(price) && price > 0) {
      for (const [side, t] of [['up', inp.wf.up], ['down', inp.wf.down]]) {
        if (!t || t.kind !== 'likvidation' || !isNum(t.price) || !isNum(t.usd)) continue;
        if (Math.abs(t.price - price) / price > near) continue;
        if (side === 'up') upUsd += t.usd;
        else downUsd += t.usd;
      }
    }
    if (upUsd + downUsd > 0) {
      detail = `Ovanför ${svUsd(upUsd)} vs under ${svUsd(downUsd)}`;
      if (upUsd > downUsd) dir = 'up';
      else if (downUsd > upUsd) dir = 'down';
    }
  }
  chips.push({ key: 'liq', label: 'Likvidation', dir, weight: CHIP_WEIGHTS.Likvidation, detail });

  let num = 0;
  let den = 0;
  for (const c of chips) {
    const sign = c.dir === 'up' ? 1 : c.dir === 'down' ? -1 : 0;
    num += c.weight * sign;
    den += c.weight;
  }
  const score = den > 0 ? Math.round((num / den) * 100) : 0;
  const label = score >= 15 ? 'Upp' : score <= -15 ? 'Ner' : 'Delad';

  return { score, label, chips };
}

/* ------------------------------------------------------------------ */
/* 4. Prognos                                                          */
/* ------------------------------------------------------------------ */

function horizonText(minutes) {
  if (!isNum(minutes) || minutes <= 0) return 'nästa timme';
  if (minutes >= 36 * 60) return `nästa ${svDuration(minutes)}`;
  if (minutes <= 40) return 'nästa halvtimme';
  if (minutes <= 80) return 'nästa timme';
  return `nästa ${Math.round(minutes / 60)} timmar`;
}

/**
 * Vart priset sannolikt går inom horisonten (ESTIMAT).
 *
 * Modell:
 *   attraktion(dir) = Σ w * usd_M / distPct^1.2   (distPct i procent, golv 0,05)
 *     w: vägg 1,0, dragen vägg 0,25, likvidationskluster 0,6 (0,35 om
 *        liq.sourceHint === 'svag'), POC 0,3.
 *   pUpRaw = A_up/(A_up+A_down), 0,5 om båda är 0.
 *   C = confluence-score/100, pUp = clamp(pUpRaw + 0,15*C, 0,05, 0,95).
 *   pChop = clamp((dMin/expectedMovePct - 0,4)/1,2, 0,05, 0,75), 0,35 utan ATR.
 *   pUp *= (1-pChop), pDown = 1-pChop-pUp.
 *
 * @param {{price?:number,wf?:Object,walls?:Array,liq?:Object,market?:Object,flow?:Object,
 *          bookStats?:Object,profile?:Object,tfSec?:number,horizonBars?:number,conf?:Object}} [input]
 * @returns {{up:Object|null,down:Object|null,pUp:number,pDown:number,pChop:number,
 *          primary:'up'|'down'|'chop',horizonMin:number,expectedMovePct:number,headline:string}}
 */
export function forecast(input = {}) {
  const inp = input && typeof input === 'object' ? input : {};
  const cs = cleanCandles(inp.candles);
  const price = priceOf(inp, cs);
  const horizonBars = isNum(inp.horizonBars) && inp.horizonBars > 0 ? inp.horizonBars : 12;
  const tfSec = isNum(inp.tfSec) && inp.tfSec > 0 ? inp.tfSec : 300;
  const minutes = Math.round((tfSec / 60) * horizonBars);
  const hText = horizonText(minutes);
  // Intradag (≤ 80 min) behåller "~1 h"; längre horisonter skrivs mänskligt ("~12 timmar", "~2 dygn").
  const shortH = minutes <= 80 ? '~1 h' : `~${svDuration(minutes)}`;

  if (!isNum(price) || price <= 0) {
    return {
      up: null,
      down: null,
      pUp: 0.5,
      pDown: 0.5,
      pChop: 0,
      primary: 'up',
      horizonMin: minutes,
      expectedMovePct: 0,
      headline: 'Sidledes – väntar på pris',
    };
  }

  const levels = collectLevels(price, inp.walls, inp.liq, inp.profile);

  const attraction = (list) =>
    list.reduce((sum, l) => {
      const dist = Math.max(Math.abs((l.price - price) / price) * 100, 0.05);
      return sum + (l.weight * (l.usd / 1e6)) / Math.pow(dist, 1.2);
    }, 0);

  const aUp = attraction(levels.ups);
  const aDown = attraction(levels.downs);
  const pUpRaw = aUp + aDown > 0 ? aUp / (aUp + aDown) : 0.5;

  const conf = inp.conf && isNum(inp.conf.score)
    ? inp.conf
    : confluence({ candles: cs, market: inp.market, bookStats: inp.bookStats, flow: inp.flow, wf: inp.wf, profile: inp.profile, price, walls: inp.walls, liq: inp.liq });
  const C = clampNum(conf.score / 100, -1, 1);

  let pUp = clampNum(pUpRaw + 0.15 * C, 0.05, 0.95);

  const atrPct = isNum(inp.market?.atrPct) && inp.market.atrPct > 0 ? inp.market.atrPct : 0;
  const expectedMovePct = atrPct > 0 ? round2(atrPct * Math.sqrt(horizonBars)) : 0;

  let dMin = Infinity;
  for (const l of [...levels.ups, ...levels.downs]) {
    dMin = Math.min(dMin, Math.abs((l.price - price) / price) * 100);
  }

  let pChop;
  if (expectedMovePct > 0) {
    pChop = clampNum((dMin / expectedMovePct - 0.4) / 1.2, 0.05, 0.75);
  } else {
    pChop = 0.35;
  }

  pUp = clampNum(pUp * (1 - pChop), 0, 1 - pChop);
  const pDown = clampNum(1 - pChop - pUp, 0, 1);

  // Avrunda till heltal och lägg resten på största posten så summan blir 100.
  let u = Math.round(pUp * 100);
  let d = Math.round(pDown * 100);
  let c = Math.round(pChop * 100);
  let rest = 100 - (u + d + c);
  if (rest !== 0) {
    if (u >= d && u >= c) u += rest;
    else if (d >= c) d += rest;
    else c += rest;
  }
  u = Math.max(0, u);
  d = Math.max(0, d);
  c = Math.max(0, c);
  pUp = u / 100;
  const pDownF = d / 100;
  const pChopF = c / 100;

  const nearest = (arr) => {
    let best = null;
    for (const l of arr) {
      if (l.status === 'dragen') continue;
      if (!best || Math.abs(l.price - price) < Math.abs(best.price - price)) best = l;
    }
    if (!best) {
      for (const l of arr) if (!best || Math.abs(l.price - price) < Math.abs(best.price - price)) best = l;
    }
    return best;
  };

  const pack = (l) =>
    l
      ? {
          price: round1(l.price),
          usd: Math.round(l.usd),
          distPct: round2((Math.abs(l.price - price) / price) * 100),
        }
      : null;

  const up = pack(nearest(levels.ups));
  const down = pack(nearest(levels.downs));

  const primary = pChopF >= pUp && pChopF >= pDownF ? 'chop' : pUp >= pDownF ? 'up' : 'down';

  let headline;
  if (primary === 'up' && up) {
    headline = `Upp till ${svPrice(up.price)} – ${svPct(pUp * 100)} chans inom ${shortH}`;
  } else if (primary === 'down' && down) {
    headline = `Ner till ${svPrice(down.price)} – ${svPct(pDownF * 100)} chans inom ${shortH}`;
  } else if (up && down) {
    headline = `Sidledes mellan ${svPrice(down.price)} och ${svPrice(up.price)} – ${svPct(pChopF * 100)} chans ${hText}`;
  } else if (up || down) {
    headline = `Sidledes kring ${svPrice((up || down).price)} – ${svPct(pChopF * 100)} chans ${hText}`;
  } else {
    headline = `Sidledes – ${svPct(pChopF * 100)} chans ${hText}`;
  }

  return {
    up,
    down,
    pUp,
    pDown: pDownF,
    pChop: pChopF,
    primary,
    horizonMin: minutes,
    expectedMovePct,
    headline,
  };
}

/* ------------------------------------------------------------------ */
/* 5. Magnetskala                                                      */
/* ------------------------------------------------------------------ */

/**
 * Nivåer ovan/under priset, närmast först (max maxRows, blandat båda sidor).
 * distPct är signerad: + ovan priset, - under.
 * Dragna väggar tas bort – de är fejk och inte magneter.
 *
 * @param {{price?:number,walls?:Array,liq?:Object,profile?:Object,maxRows?:number}} [input]
 * @returns {{rows:Array<{price:number,distPct:number,usd:number,kind:string,
 *          side:'up'|'down',ex:string|null,strength:number}>,nearestUp:Object|null,nearestDown:Object|null}}
 */
export function ladder(input = {}) {
  const inp = input && typeof input === 'object' ? input : {};
  const cs = cleanCandles(inp.candles);
  const price = priceOf(inp, cs);
  const maxRows = isNum(inp.maxRows) && inp.maxRows > 0 ? Math.floor(inp.maxRows) : 10;
  const out = { rows: [], nearestUp: null, nearestDown: null };
  if (!isNum(price) || price <= 0) return out;

  const items = [];
  for (const w of Array.isArray(inp.walls) ? inp.walls : []) {
    if (!w || !isNum(w.price) || !isNum(w.usd) || w.usd <= 0) continue;
    if (w.status === 'dragen') continue;
    items.push({ price: w.price, usd: w.usd, kind: 'Vägg', ex: w.topEx ?? null });
  }
  for (const z of topClusters(inp.liq?.above || [], 24, 0.0025)) {
    items.push({ price: z.price, usd: z.usd, kind: 'Likv.', ex: null });
  }
  for (const z of topClusters(inp.liq?.below || [], 24, 0.0025)) {
    items.push({ price: z.price, usd: z.usd, kind: 'Likv.', ex: null });
  }
  const poc = inp.profile?.poc;
  if (isNum(poc) && poc > 0) {
    const usd = pocUsdProxy(inp.profile, items.map((it) => it.usd));
    if (usd > 0) items.push({ price: poc, usd, kind: 'POC', ex: null });
  }

  const clean = items.filter((it) => isNum(it.price) && it.price > 0 && isNum(it.usd) && it.usd > 0);
  if (clean.length === 0) return out;

  const shaped = clean
    .map((it) => ({
      price: round1(it.price),
      distPct: round2(((it.price - price) / price) * 100),
      usd: Math.round(it.usd),
      kind: it.kind,
      side: it.price >= price ? 'up' : 'down',
      ex: it.ex ?? null,
      _abs: Math.abs(it.price - price),
      _usd: it.usd,
    }))
    .sort((a, b) => a._abs - b._abs);

  const top = shaped.slice(0, maxRows);
  // Styrkan är relativ till största nivån i den returnerade listan.
  const maxUsd = top.reduce((m, r) => Math.max(m, r._usd), 0);
  const rows = top.map((r) => ({
    price: r.price,
    distPct: r.distPct,
    usd: r.usd,
    kind: r.kind,
    side: r.side,
    ex: r.ex,
    strength: maxUsd > 0 ? round2(clampNum(r._usd / maxUsd, 0, 1)) : 0,
  }));

  const pack = (r) =>
    r
      ? { price: r.price, distPct: r.distPct, usd: r.usd, kind: r.kind, side: r.side, ex: r.ex }
      : null;

  return {
    rows,
    nearestUp: pack(shaped.find((r) => r.side === 'up')),
    nearestDown: pack(shaped.find((r) => r.side === 'down')),
  };
}

/* ------------------------------------------------------------------ */
/* 5b. Orderplan: limitordrar att lägga innan priset kommer dit        */
/* ------------------------------------------------------------------ */

/** Tak för målen i orderplanen, i procent från limit (intradag; swing sätter egna). */
const TP1_MAX_PCT = 1.2;
const TP2_MAX_PCT = 2.0;

/** Storleksklasser för ordrar: små ordrar blandas aldrig ihop med stora. */
export const BIG_USD = 10_000_000;
export const MED_USD = 2_000_000;

/** {key:'stor'|'medel'|'liten', label, isBig}. Okänt/0 -> liten. */
export function orderTier(usd) {
  const u = isNum(usd) && usd > 0 ? usd : 0;
  if (u >= BIG_USD) return { key: 'stor', label: 'STOR', isBig: true };
  if (u >= MED_USD) return { key: 'medel', label: 'MEDEL', isBig: false };
  return { key: 'liten', label: 'LITEN', isBig: false };
}

/** Lägen: intradag (timmen) och swing (dygnen). Bara band, mål-tak, horisont och minRR skiljer. */
export const MODE_PRESETS = Object.freeze({
  intraday: Object.freeze({
    key: 'intraday', label: 'Intradag', bandPct: 1.5, tp1MaxPct: TP1_MAX_PCT, tp2MaxPct: TP2_MAX_PCT,
    horizonBars: 12, horizonMin: 60, minRR: 1.0, bigUsd: BIG_USD,
  }),
  swing: Object.freeze({
    key: 'swing', label: 'Swing', bandPct: 5.0, tp1MaxPct: 4.0, tp2MaxPct: 7.0,
    horizonBars: 48, horizonMin: 2880, minRR: 1.2, bigUsd: BIG_USD,
  }),
});

/** Preset för ett läge, med fallback till intradag. */
export function modeOf(mode) {
  const k = typeof mode === 'string' ? mode : mode && typeof mode === 'object' ? mode.key : null;
  return k === 'swing' ? MODE_PRESETS.swing : MODE_PRESETS.intraday;
}

/** Mänsklig längd: < 90 min -> "45 min", < 36 h -> "4 timmar" (1 timme), annars "2 dygn". */
function svDuration(minutes) {
  if (!isNum(minutes) || minutes <= 0) return '60 min';
  if (minutes < 90) return `${Math.round(minutes)} min`;
  if (minutes < 36 * 60) {
    const h = Math.round(minutes / 60);
    return `${h} ${h === 1 ? 'timme' : 'timmar'}`;
  }
  return `${Math.round(minutes / 1440)} dygn`;
}

/** 1,2 % / 4 % – decimal bara när den behövs. */
function svPctTrim(v) {
  if (!isNum(v)) return '– %';
  return svPct(v, Math.abs(v - Math.round(v)) < 1e-9 ? 0 : 1);
}
/** Minsta antal historiska fönster för att reach ska få en siffra. */
const REACH_MIN_SAMPLES = 30;

/**
 * Empirisk träfffrekvens: hur ofta nådde priset minst |distPct| % bort från
 * ett ljus stängningskurs inom de följande `bars` ljusen?
 *  - köp ('buy'/'long'): low_j ≤ close_i × (1 − |d|/100)
 *  - sälj ('sell'/'short'): high_j ≥ close_i × (1 + |d|/100)
 * Bara ljus med ett helt framåtfönster räknas. Fönstren överlappar, så fallen
 * är inte oberoende. Ren funktion, deterministisk.
 *
 * @param {Array} candles
 * @param {number} distPct avstånd i procent (tecknet ignoreras)
 * @param {number} [bars=12]
 * @param {'buy'|'sell'|'long'|'short'} [side='buy']
 * @returns {{rate:number,hits:number,samples:number}}
 */
export function touchRate(candles, distPct, bars = 12, side = 'buy') {
  const cs = cleanCandles(candles);
  const nBars = isNum(bars) && bars > 0 ? Math.floor(bars) : 12;
  const d = isNum(distPct) ? Math.abs(distPct) / 100 : NaN;
  const out = { rate: 0, hits: 0, samples: 0 };
  if (!isNum(d)) return out;
  const isBuy = !(side === 'sell' || side === 'short');
  let hits = 0;
  let samples = 0;
  for (let i = 0; i + nBars < cs.length; i++) {
    const close = cs[i].close;
    if (!isNum(close) || close <= 0) continue;
    samples += 1;
    const lvl = isBuy ? close * (1 - d) : close * (1 + d);
    for (let j = i + 1; j <= i + nBars; j++) {
      const c = cs[j];
      const lo = isNum(c.low) ? c.low : c.close;
      const hi = isNum(c.high) ? c.high : c.close;
      if (isBuy ? lo <= lvl : hi >= lvl) {
        hits += 1;
        break;
      }
    }
  }
  out.hits = hits;
  out.samples = samples;
  out.rate = samples > 0 ? round2(hits / samples) : 0;
  return out;
}

/** "senaste dygnet" / "senaste 6 timmarna" / "senaste 3 dygnen" utifrån historikens längd. */
function periodText(nCandles, tfSec) {
  const hours = (nCandles * (isNum(tfSec) && tfSec > 0 ? tfSec : 300)) / 3600;
  if (hours >= 18 && hours <= 36) return 'senaste dygnet';
  if (hours < 18) return `senaste ${Math.max(1, Math.round(hours))} timmarna`;
  return `senaste ${Math.round(hours / 24)} dygnen`;
}

/** reach-objektet för en order (SPEC 3). */
function reachOf(cs, distPct, bars, dir, tfSec) {
  const tr = touchRate(cs, distPct, bars, dir === 'short' ? 'sell' : 'buy');
  if (tr.samples < REACH_MIN_SAMPLES) {
    return { pct: null, hits: tr.hits, samples: tr.samples, bars, text: 'Kan inte avgöras – för lite historik.' };
  }
  return {
    pct: clampNum(Math.round((tr.hits / tr.samples) * 100), 0, 100),
    hits: tr.hits,
    samples: tr.samples,
    bars,
    text: `Nåddes ${tr.hits} av ${tr.samples} gånger ${periodText(cs.length, tfSec)}.`,
  };
}

/** Zonen mellan högsta köp-limit och lägsta sälj-limit, eller null. */
function idleZone(orders) {
  let low = null;
  let high = null;
  for (const o of Array.isArray(orders) ? orders : []) {
    if (!o || !isNum(o.limit)) continue;
    if (o.dir === 'long' && (low == null || o.limit > low)) low = o.limit;
    if (o.dir === 'short' && (high == null || o.limit < high)) high = o.limit;
  }
  if (low == null || high == null || !(high > low)) return null;
  return { low, high, text: `Mellan ${svPrice(low)} och ${svPrice(high)} gör du inget.` };
}

/**
 * Bygger en plan med limitordrar på nivåer som ligger framför priset, så
 * användaren kan lägga ordrarna i förväg i stället för att jaga.
 *
 * Regler:
 *  - Long planeras under priset (köp vid stöd), short över priset (sälj vid motstånd).
 *  - Limit läggs strax framför nivån (0,02 %) så den fylls innan nivån försvaras.
 *  - SL minst max(0,30 %, 0,9 × ATR) bakom nivån.
 *  - TP1 = närmaste nivå på andra sidan som ligger minst 0,30 % bort,
 *    annars scenariots mål, annars förväntad rörelse.
 *  - Planer med R:R under 1,0 eller längre än 3 % bort kastas.
 *
 * @param {{price?:number,walls?:Array,liq?:object,profile?:object,
 *          scenarios?:Array,atrPct?:number,tfSec?:number,horizonMin?:number,
 *          expectedMovePct?:number,maxOrders?:number,minRR?:number,
 *          biasDir?:'upp'|'ner'|'neutral'}} [input]
 * @returns {{orders:Array,note:string,nearest:object|null,count:number}}
 */
export function orderPlan(input = {}) {
  const inp = input && typeof input === 'object' ? input : {};
  const price = isNum(inp.price) && inp.price > 0 ? inp.price : null;
  const out = { orders: [], note: 'Ingen orderplan ännu.', nearest: null, count: 0, idle: null };
  if (price == null) return out;

  const maxOrders = isNum(inp.maxOrders) && inp.maxOrders > 0 ? Math.floor(inp.maxOrders) : 3;
  const minRR = isNum(inp.minRR) && inp.minRR > 0 ? inp.minRR : 1.0;
  const tp1MaxPct = isNum(inp.tp1MaxPct) && inp.tp1MaxPct > 0 ? inp.tp1MaxPct : TP1_MAX_PCT;
  const tp2MaxPct = isNum(inp.tp2MaxPct) && inp.tp2MaxPct > 0 ? Math.max(inp.tp2MaxPct, tp1MaxPct) : Math.max(TP2_MAX_PCT, tp1MaxPct);
  // Hur långt bort nivåer får ligga (procent). Swing tittar längre bort.
  const rangePct = isNum(inp.levelRangePct) && inp.levelRangePct > 0 ? inp.levelRangePct : 3;
  const atrPct = isNum(inp.atrPct) && inp.atrPct > 0 ? inp.atrPct : 0;
  const tfSec = isNum(inp.tfSec) && inp.tfSec > 0 ? inp.tfSec : 300;
  const horizonMin = isNum(inp.horizonMin) && inp.horizonMin > 0 ? Math.round(inp.horizonMin) : 60;
  const movePct = isNum(inp.expectedMovePct) && inp.expectedMovePct > 0 ? inp.expectedMovePct : 0;
  const biasDir = inp.biasDir === 'upp' || inp.biasDir === 'ner' ? inp.biasDir : null;
  // Entry som redan visas som "Läget nu" ska inte upprepas i orderplanen.
  const excludeEntry = isNum(inp.excludeEntry) && inp.excludeEntry > 0 ? inp.excludeEntry : null;

  // Minsta stoppavstånd i procent – samma golv som setupIdeas använder.
  const slPct = Math.max(0.30, 0.9 * atrPct);

  /* ---- Nivåer: väggar, likvidationszoner och POC ---- */
  const levels = [];
  const wallLevel = (w) => ({
    price: w.price,
    usd: isNum(w.usd) ? w.usd : 0,
    kind: w.side === 'bid' ? 'Köpvägg' : w.side === 'ask' ? 'Säljvägg' : 'Vägg',
    // Samma heuristik som participants(): gammal stororder = institution.
    owner: isNum(w.ageSec) && w.ageSec >= 90 && w.usd >= 250_000 ? 'inst' : w.usd >= 400_000 ? 'val' : null,
    isWall: true,
    side: w.side,
  });
  // Stora väggar (10M+) som en liten nivå kan flyttas till.
  const bigWalls = [];
  for (const w of Array.isArray(inp.walls) ? inp.walls : []) {
    if (!w || !isNum(w.price) || w.price <= 0 || w.status === 'dragen') continue;
    levels.push(wallLevel(w));
    if (isNum(w.usd) && w.usd >= BIG_USD) bigWalls.push(wallLevel(w));
  }
  for (const z of topClusters(inp.liq?.above || [], 12, 0.0025)) {
    if (isNum(z.price) && z.price > 0) levels.push({ price: z.price, usd: z.usd, kind: 'Likvidationszon' });
  }
  for (const z of topClusters(inp.liq?.below || [], 12, 0.0025)) {
    if (isNum(z.price) && z.price > 0) levels.push({ price: z.price, usd: z.usd, kind: 'Likvidationszon' });
  }
  const poc = inp.profile?.poc;
  if (isNum(poc) && poc > 0) levels.push({ price: poc, usd: 0, kind: 'Mest handlade pris' });

  // Nivåer närmare varandra än 0,12 % slås ihop – annars blir planen dubbel.
  const uniq = [];
  for (const l of levels.sort((a, b) => Math.abs(a.price - price) - Math.abs(b.price - price))) {
    if (Math.abs(l.price - price) / price > rangePct / 100) continue;
    if (uniq.some((u) => Math.abs(u.price - l.price) / l.price < 0.0012)) continue;
    uniq.push(l);
  }
  if (!uniq.length) {
    out.note = `Inga nivåer inom ${svPctTrim(rangePct)} – ingen limitorder att lägga just nu.`;
    return out;
  }

  const scen = Array.isArray(inp.scenarios) ? inp.scenarios : [];
  const probOf = (dir) => {
    const key = dir === 'long' ? 'up' : 'down';
    const hit = scen.find((s) => s && s.key === key && isNum(s.prob));
    return hit ? hit.prob : null;
  };
  const targetOf = (dir) => {
    const key = dir === 'long' ? 'up' : 'down';
    const hit = scen.find((s) => s && s.key === key && isNum(s.target));
    return hit ? hit.target : null;
  };

  // Nivåer på andra sidan som TP-kandidater.
  const above = uniq.filter((l) => l.price > price).map((l) => l.price).sort((a, b) => a - b);
  const below = uniq.filter((l) => l.price < price).map((l) => l.price).sort((a, b) => b - a);

  const plans = [];
  for (const l0 of uniq) {
    const dir = l0.price < price ? 'long' : 'short';
    const isLong = dir === 'long';
    // En liten nivå (< 2M) får inte dölja en stor vägg (10M+) strax bakom den:
    // inom 0,6 %, samma sida, inte närmare priset -> lägg ordern vid den stora.
    let l = l0;
    let snappedToBig = false;
    if (!(isNum(l0.usd) && l0.usd >= MED_USD)) {
      let best = null;
      for (const b of bigWalls) {
        if (isLong ? !(b.price < price) || b.side === 'ask' : !(b.price > price) || b.side === 'bid') continue;
        if (isLong ? b.price > l0.price : b.price < l0.price) continue; // stora ligger närmare priset
        const d = Math.abs(b.price - l0.price) / l0.price;
        if (d > 0.006) continue;
        if (!best || d < Math.abs(best.price - l0.price) / l0.price) best = b;
      }
      if (best) {
        l = best;
        snappedToBig = true;
      }
    }
    const limit = round1(isLong ? l.price * 1.0002 : l.price * 0.9998);
    const distPct = round2(((limit - price) / price) * 100);
    if (Math.abs(distPct) < 0.01) continue;
    if (excludeEntry != null && Math.abs(limit - excludeEntry) / price < 0.0015) continue;

    const sl = round1(isLong ? limit * (1 - slPct / 100) : limit * (1 + slPct / 100));

    // TP1: närmaste nivå på andra sidan, minst 0,30 % och högst 1,2 % från limit.
    const minTpDist = limit * 0.003;
    const maxTp1Dist = limit * (tp1MaxPct / 100);
    const maxTp2Dist = limit * (tp2MaxPct / 100);
    const inTp1 = (p) => (isLong
      ? p > limit + minTpDist && p <= limit + maxTp1Dist
      : p < limit - minTpDist && p >= limit - maxTp1Dist);
    let tp1 = null;
    {
      const cand = (isLong ? above : below).filter(inTp1);
      if (cand.length) tp1 = cand[0];
    }
    if (tp1 == null) {
      const tgt = targetOf(dir);
      if (isNum(tgt) && inTp1(tgt)) tp1 = tgt;
    }
    if (tp1 == null) {
      const fallback = clampNum(Math.max(0.45, movePct || 0), 0.45, tp1MaxPct);
      tp1 = isLong ? limit * (1 + fallback / 100) : limit * (1 - fallback / 100);
    }
    tp1 = round1(tp1);

    // TP2: nästa nivå bortom TP1 inom 2,0 % från limit, annars 1,6 × TP1-avståndet (tak 2,0 %).
    const tp2Cap = isLong ? limit + maxTp2Dist : limit - maxTp2Dist;
    let tp2 = null;
    if (isLong) {
      const cand = above.filter((p) => p > tp1 * 1.0005 && p <= tp2Cap);
      if (cand.length) tp2 = cand[0];
    } else {
      const cand = below.filter((p) => p < tp1 * 0.9995 && p >= tp2Cap);
      if (cand.length) tp2 = cand[0];
    }
    if (tp2 == null) {
      tp2 = isLong ? tp1 + (tp1 - limit) * 0.6 : tp1 - (limit - tp1) * 0.6;
      tp2 = isLong ? Math.min(tp2, tp2Cap) : Math.max(tp2, tp2Cap);
    }
    tp2 = round1(tp2);

    const risk = Math.abs(limit - sl);
    const reward = Math.abs(tp1 - limit);
    const rr = risk > 0 ? round2(reward / risk) : 0;
    if (risk <= 0 || rr < minRR) continue;

    const prob = probOf(dir);
    const q = rr >= 1.5 && (prob == null || prob >= 52) ? 'A' : rr >= 1.2 ? 'B' : 'C';
    // Går ordern med eller mot lutningen? Viktigt att se innan man lägger den.
    const withBias = biasDir == null ? null : (biasDir === 'upp') === isLong;
    const absDist = Math.abs(distPct);
    const status = absDist <= 0.25 ? 'nära' : 'väntar';

    const ownerTxt = l.owner === 'inst' ? ' (institution)' : l.owner === 'val' ? ' (val)' : '';
    const snapTxt = snappedToBig ? ` – stor order, flyttad från mindre nivå ${svPrice(l0.price)}` : '';
    const why = `${l.kind}${l.usd ? ' ' + svUsd(l.usd) : ''}${ownerTxt} på ${svPrice(l.price)}${snapTxt} – limitordern strax framför, stopp ${svDistPct(slPct)} bakom.`;
    const wallUsd = l.isWall && isNum(l.usd) ? Math.round(l.usd) : 0;
    const tier = orderTier(wallUsd);

    plans.push({
      dir,
      limit,
      distPct,
      absDist,
      sl,
      tp1,
      tp2,
      rr,
      prob,
      quality: q,
      withBias,
      status,
      level: round1(l.price),
      levelKind: l.kind,
      usd: Math.round(l.usd || 0),
      wallUsd,
      tier,
      isBig: tier.isBig,
      snappedToBig,
      why,
      validText: `Gäller ~${svDuration(horizonMin)}, eller tills ett ${svTf(tfSec)}-ljus stänger ${isLong ? 'under' : 'över'} ${svPrice(sl)}.`,
      // Priset har redan passerat nivån? Då är ordern inte längre "innan".
      passed: isLong ? price < limit : price > limit,
    });
  }

  plans.sort((a, b) => a.absDist - b.absDist);
  // En flyttad order kan hamna på samma limit som den stora väggens egen order.
  const seenLimit = new Set();
  const picked = plans
    .filter((p) => {
      if (p.passed || seenLimit.has(p.limit)) return false;
      seenLimit.add(p.limit);
      return true;
    })
    .slice(0, maxOrders);
  if (!picked.length) {
    out.note = excludeEntry != null
      ? 'Inga andra limitordrar just nu – läget som gäller står under Läget nu.'
      : 'Inga limitordrar värda att lägga just nu – vinst mot risk eller avstånd räcker inte.';
    return out;
  }

  // Chansen att priset når limitpriset: empirisk träfffrekvens ur historiken.
  const cs = cleanCandles(inp.candles);
  const horizonBars = isNum(inp.horizonBars) && inp.horizonBars > 0 ? Math.floor(inp.horizonBars) : 12;
  for (const p of picked) p.reach = reachOf(cs, p.distPct, horizonBars, p.dir, tfSec);

  const n = picked[0];
  const dirWord = (d) => (d === 'long' ? 'köp' : 'sälj');
  out.orders = picked;
  out.count = picked.length;
  out.nearest = picked[0];
  out.idle = idleZone(picked);
  out.note = `${picked.length} ${picked.length === 1 ? 'limitorder' : 'limitordrar'} väntar – närmast ${dirWord(n.dir)} på ${svPrice(n.limit)} (${svDistPct(n.absDist)} ${n.distPct < 0 ? 'under' : 'över'} priset).`;
  return out;
}

/* ------------------------------------------------------------------ */
/* 6. Självtest: närmaste nivå först?                                  */
/* ------------------------------------------------------------------ */

/**
 * Mäter kärnpåståendet "priset når den närmaste nivån först" på historik,
 * utan väggar: swing-high/low (pivotSpan 5) fungerar som nivåer.
 * För varje prov predikteras den procentuellt närmaste pivoten och vi går
 * framåt max horizonBars. Miss (inget nås) räknas som fel.
 *
 * @param {Array} candles
 * @param {{horizonBars?:number,pivotSpan?:number,maxSamples?:number,minCandles?:number}} [opts]
 * @returns {{samples:number,hits:number,hitRate:number,avgBars:number,
 *          horizonBars:number,pivotSpan:number,note:string}}
 */
export function backtestNearest(candles, opts = {}) {
  const horizonBars = isNum(opts.horizonBars) && opts.horizonBars > 0 ? Math.floor(opts.horizonBars) : 12;
  const pivotSpan = isNum(opts.pivotSpan) && opts.pivotSpan > 0 ? Math.floor(opts.pivotSpan) : 5;
  const maxSamples = isNum(opts.maxSamples) && opts.maxSamples > 0 ? Math.floor(opts.maxSamples) : 48;
  const minCandles = isNum(opts.minCandles) && opts.minCandles > 0 ? Math.floor(opts.minCandles) : 80;
  const neutral = {
    samples: 0,
    hits: 0,
    hitRate: 0,
    avgBars: 0,
    horizonBars,
    pivotSpan,
    note: `För lite historik för självtest (${minCandles} ljus krävs).`,
  };

  try {
    const cs = cleanCandles(candles);
    const n = cs.length;
    if (n < minCandles) return neutral;

    const pivotHigh = [];
    const pivotLow = [];
    for (let i = pivotSpan; i < n - pivotSpan; i++) {
      const h = cs[i].high;
      const l = cs[i].low;
      if (!isNum(h) || !isNum(l)) continue;
      let isHigh = true;
      let isLow = true;
      for (let j = i - pivotSpan; j <= i + pivotSpan; j++) {
        if (j === i) continue;
        const cj = cs[j];
        if (!isNum(cj.high) || !isNum(cj.low)) continue;
        // Strikt jämförelse: lika hög/låg granne diskvalificerar inte, annars
        // blir platta toppar (t.ex. high = max(open, close)) aldrig pivoter.
        if (cj.high > h) isHigh = false;
        if (cj.low < l) isLow = false;
        if (!isHigh && !isLow) break;
      }
      if (isHigh) pivotHigh.push(i);
      if (isLow) pivotLow.push(i);
    }

    const first = pivotSpan;
    const last = n - 1 - horizonBars;
    if (last < first || pivotHigh.length + pivotLow.length === 0) return neutral;

    const eligible = [];
    for (let i = first; i <= last; i++) eligible.push(i);
    if (eligible.length === 0) return neutral;

    const idxs = [];
    if (eligible.length <= maxSamples) {
      idxs.push(...eligible);
    } else {
      const step = (eligible.length - 1) / (maxSamples - 1);
      const seen = new Set();
      for (let k = 0; k < maxSamples; k++) {
        const i = eligible[Math.floor(k * step)];
        if (!seen.has(i)) {
          seen.add(i);
          idxs.push(i);
        }
      }
    }

    let samples = 0;
    let hits = 0;
    let barsSum = 0;
    let barsCount = 0;

    for (const i of idxs) {
      const close = cs[i].close;
      if (!isNum(close) || close <= 0) continue;

      let up = null;
      let down = null;
      for (const p of pivotHigh) {
        if (p >= i) break;
        const px = cs[p].high;
        if (!isNum(px) || px <= close) continue;
        if (!up || px < up.price) up = { price: px };
      }
      for (const p of pivotLow) {
        if (p >= i) break;
        const px = cs[p].low;
        if (!isNum(px) || px >= close) continue;
        if (!down || px > down.price) down = { price: px };
      }
      if (!up && !down) continue;

      let predict;
      if (up && down) predict = up.price - close <= close - down.price ? 'up' : 'down';
      else predict = up ? 'up' : 'down';

      let outcome = null;
      let bars = 0;
      const stop = Math.min(n - 1, i + horizonBars);
      for (let j = i + 1; j <= stop; j++) {
        const c = cs[j];
        const hitUp = up && isNum(c.high) && c.high >= up.price;
        const hitDown = down && isNum(c.low) && c.low <= down.price;
        if (hitUp && hitDown) {
          // Båda i samma ljus: anta att den närmaste (predikterade) nåddes först.
          outcome = predict;
        } else if (hitUp) outcome = 'up';
        else if (hitDown) outcome = 'down';
        if (outcome) {
          bars = j - i;
          break;
        }
      }

      samples += 1;
      if (outcome === predict) {
        hits += 1;
        barsSum += bars;
        barsCount += 1;
      }
    }

    if (samples === 0) return neutral;

    const hitRate = round2(hits / samples);
    const avgBars = barsCount > 0 ? round1(barsSum / barsCount) : 0;
    return {
      samples,
      hits,
      hitRate,
      avgBars,
      horizonBars,
      pivotSpan,
      note: `Närmaste nivå först: ${svPct(hitRate * 100)} rätt (${samples} fall, ${horizonBars} ljus horisont)`,
    };
  } catch {
    return neutral;
  }
}

/* ------------------------------------------------------------------ */
/* 6b. Fråga 1: var väntar ordrarna?                                   */
/* ------------------------------------------------------------------ */

/** Samma tumregel som participants(): gammal stororder = institution, stor = val. */
function ownerOf(usd, ageSec) {
  if (!isNum(usd)) return null;
  if (isNum(ageSec) && ageSec >= 90 && usd >= 250_000) return 'inst';
  if (usd >= 400_000) return 'val';
  return null;
}

/**
 * Närmaste köpvägg under och närmaste säljvägg över priset inom bandPct %
 * (väggarna har redan passerat storleksfiltret). sellBiggest/buyBiggest =
 * största väggen inom bandet, null om den är samma som den närmaste.
 * Väggar med status 'dragen' räknas inte. Ren funktion.
 *
 * @param {{price?:number,walls?:Array,bandPct?:number}} [input]
 * @returns {{sell:object|null,buy:object|null,sellTotalUsd:number,buyTotalUsd:number,bandPct:number,text:string}}
 */
export function waitingOrders(input = {}) {
  const inp = input && typeof input === 'object' ? input : {};
  const bandPct = isNum(inp.bandPct) && inp.bandPct > 0 ? inp.bandPct : 1.5;
  const price = isNum(inp.price) && inp.price > 0 ? inp.price : null;
  const bigUsd = isNum(inp.bigUsd) && inp.bigUsd > 0 ? inp.bigUsd : BIG_USD;
  const out = {
    sell: null, buy: null, sellBiggest: null, buyBiggest: null, bigSell: null, bigBuy: null,
    sellTotalUsd: 0, buyTotalUsd: 0, bandPct, text: '',
  };
  const bandTxt = svPctTrim(bandPct);
  if (price == null) {
    out.text = 'Kan inte avgöras – priset saknas.';
    return out;
  }
  let buy = null;
  let sell = null;
  let buyBig = null;
  let sellBig = null;
  let buyHuge = null; // närmaste order ≥ 10M
  let sellHuge = null;
  let buyTot = 0;
  let sellTot = 0;
  for (const w of Array.isArray(inp.walls) ? inp.walls : []) {
    if (!w || !isNum(w.price) || w.price <= 0 || !isNum(w.usd) || w.usd <= 0) continue;
    if (w.status === 'dragen') continue;
    const dist = ((w.price - price) / price) * 100;
    if (Math.abs(dist) > bandPct) continue;
    if (w.price < price && w.side !== 'ask') {
      buyTot += w.usd;
      if (!buy || w.price > buy.price) buy = w;
      if (!buyBig || w.usd > buyBig.usd) buyBig = w;
      if (w.usd >= bigUsd && (!buyHuge || w.price > buyHuge.price)) buyHuge = w;
    } else if (w.price > price && w.side !== 'bid') {
      sellTot += w.usd;
      if (!sell || w.price < sell.price) sell = w;
      if (!sellBig || w.usd > sellBig.usd) sellBig = w;
      if (w.usd >= bigUsd && (!sellHuge || w.price < sellHuge.price)) sellHuge = w;
    }
  }
  const pack = (w) => {
    const tier = orderTier(w.usd);
    return {
      price: round1(w.price),
      usd: Math.round(w.usd),
      distPct: round2(((w.price - price) / price) * 100),
      ex: w.topEx ?? w.ex ?? null,
      owner: ownerOf(w.usd, w.ageSec),
      ageSec: isNum(w.ageSec) ? Math.round(w.ageSec) : null,
      tier,
      isBig: tier.isBig,
    };
  };
  out.buy = buy ? pack(buy) : null;
  out.sell = sell ? pack(sell) : null;
  out.buyBiggest = buyBig && buyBig !== buy ? pack(buyBig) : null;
  out.sellBiggest = sellBig && sellBig !== sell ? pack(sellBig) : null;
  out.bigBuy = buyHuge ? pack(buyHuge) : null;
  out.bigSell = sellHuge ? pack(sellHuge) : null;
  out.buyTotalUsd = Math.round(buyTot);
  out.sellTotalUsd = Math.round(sellTot);
  out.text = waitingText(out, bandTxt, buyHuge && buyHuge !== buy, sellHuge && sellHuge !== sell);
  return out;
}

/**
 * Svensk mening för fråga 1 (≤ 140 tecken). Närmaste order per sida med
 * storleksklass, och den närmaste 10M+-ordern separat om den ligger längre bort.
 */
function waitingText(w, bandTxt, showBigBuy, showBigSell) {
  const tierWord = (x) => x.tier.key; // 'stor' | 'medel' | 'liten'
  const near = (x, who) => `Närmaste ${who} väntar på ${svPrice(x.price)} (${svUsd(x.usd)}, ${tierWord(x)}).`;
  const buyTxt = w.buy ? near(w.buy, 'köpare') : `Ingen stor köporder inom ${bandTxt} under priset.`;
  const sellTxt = w.sell ? near(w.sell, 'säljare') : `Ingen stor säljorder inom ${bandTxt} över priset.`;
  let bigTxt;
  if (showBigBuy && showBigSell) {
    bigTxt = `10M+: köp ${svPrice(w.bigBuy.price)} (${svUsd(w.bigBuy.usd)}), sälj ${svPrice(w.bigSell.price)} (${svUsd(w.bigSell.usd)}).`;
  } else if (showBigSell) {
    bigTxt = `Stor säljorder (10M+) på ${svPrice(w.bigSell.price)} (${svUsd(w.bigSell.usd)}).`;
  } else if (showBigBuy) {
    bigTxt = `Stor köporder (10M+) på ${svPrice(w.bigBuy.price)} (${svUsd(w.bigBuy.usd)}).`;
  } else if (!w.bigBuy && !w.bigSell) {
    bigTxt = `Ingen order över 10M inom ${bandTxt}.`;
  } else {
    bigTxt = ''; // den närmaste är själv 10M+ och står redan som "stor"
  }
  let text = [buyTxt, sellTxt, bigTxt].filter(Boolean).join(' ');
  if (text.length > 140) {
    // Kort form när allt inte får plats.
    const k = (x, word, fb) => (x ? `${word} ${svPrice(x.price)} (${svUsd(x.usd)}, ${tierWord(x)})` : fb);
    const shortNear = `Närmast: ${k(w.buy, 'köp', 'ingen köporder')}, ${k(w.sell, 'sälj', 'ingen säljorder')}.`;
    text = [shortNear, bigTxt].filter(Boolean).join(' ');
  }
  return text;
}

/* ------------------------------------------------------------------ */
/* 6c. Bevisetiketter och kort lutning                                 */
/* ------------------------------------------------------------------ */

/**
 * Säkerhet i lutningen ur conviction och antal signaler som håller med.
 * Neutral lutning är alltid 'svag'.
 */
export function biasCertainty(dir, conviction, signalCount) {
  if (dir !== 'upp' && dir !== 'ner') return 'svag';
  const c = isNum(conviction) ? conviction : 0;
  const n = isNum(signalCount) ? signalCount : 0;
  if (c >= 60 && n >= 4) return 'stark';
  if (c >= 45 && n >= 3) return 'måttlig';
  return 'svag';
}

/** "Lutar svagt ner – 2 av 5 signaler." (max ~45 tecken). */
export function biasShort(dir, certainty, signalCount) {
  const n = isNum(signalCount) ? Math.max(0, Math.min(5, Math.round(signalCount))) : 0;
  if (dir !== 'upp' && dir !== 'ner') return `Ingen tydlig lutning – ${n} av 5 signaler.`;
  const adv = certainty === 'stark' ? 'starkt' : certainty === 'måttlig' ? 'måttligt' : 'svagt';
  return `Lutar ${adv} ${dir} – ${n} av 5 signaler.`;
}

/**
 * Bevisetiketter för de fem blocken (SPEC 3). Överdriver aldrig:
 * prognos och storlek är som bäst EXPERIMENTELLT, tunt underlag = OKÄNT.
 *
 * @param {{waiting?:object,who?:object,backtest?:object,plan?:object,hasBook?:boolean}} [input]
 */
export function evidenceLabels(input = {}) {
  const inp = input && typeof input === 'object' ? input : {};
  const wt = inp.waiting;
  const bt = inp.backtest;
  const plan = inp.plan;
  const hasBook = !!inp.hasBook;
  const orders = Array.isArray(plan?.orders) ? plan.orders : [];
  const capTxt = `mål 1 inom ${svPctTrim(isNum(inp.tp1MaxPct) ? inp.tp1MaxPct : TP1_MAX_PCT)}`;

  // Nämn bara börser som faktiskt har väggarna; okänd börs -> de tre vi läser.
  const EX_NAME = { okx: 'OKX', bybit: 'Bybit', kraken: 'Kraken', binanceFut: 'Binance', binanceSpot: 'Binance' };
  const exNames = [...new Set([wt?.buy?.ex, wt?.sell?.ex].map((e) => EX_NAME[e]).filter(Boolean))];
  const exTxt = exNames.length ? exNames.join('/') : 'OKX/Bybit/Kraken';
  const waiting = wt && (wt.buy || wt.sell)
    ? { label: 'VERIFIERAT', text: `Riktiga ordrar i ${exTxt}:s öppna orderbok. Kan dras tillbaka.` }
    : { label: 'OKÄNT', text: `Inga stora ordrar inom ${svPct(isNum(wt?.bandPct) ? wt.bandPct : 1.5, 1)} i orderboken just nu.` };

  const who = hasBook
    ? { label: 'EXPERIMENTELLT', text: 'Volymen är riktig; gruppindelningen är en tumregel på orderstorlek och ålder.' }
    : { label: 'OKÄNT', text: 'Orderboken är inte inläst – grupperna kan inte avgöras.' };

  const btN = bt && isNum(bt.samples) ? bt.samples : 0;
  const bias = btN >= 20
    ? {
        label: 'EXPERIMENTELLT',
        text: `Närmaste nivå först stämde ${svPct((bt.hitRate || 0) * 100)} av ${btN} fall (${bt.horizonBars || 12} ljus framåt).`,
      }
    : { label: 'OKÄNT', text: `För få historiska fall (${btN} av 20) för att pröva lutningen.` };

  let planEv;
  if (!orders.length) {
    planEv = { label: 'OKÄNT', text: 'Inga limitordrar att visa just nu.' };
  } else {
    const r = orders.find((o) => o && o.reach && isNum(o.reach.pct))?.reach;
    planEv = r
      ? {
          label: 'EXPERIMENTELLT',
          text: `Nivåerna är riktiga ordrar; chansen är historik (${r.samples} överlappande fönster, ${capTxt}).`,
        }
      : { label: 'EXPERIMENTELLT', text: `Nivåerna är riktiga ordrar (${capTxt}); chansen kan inte avgöras – för lite historik.` };
  }

  const sizing = hasBook
    ? { label: 'EXPERIMENTELLT', text: 'Väger fyra delar (stora ordrar, flöde, lutning, scenarier) – inte testad mot utfall.' }
    : { label: 'OKÄNT', text: 'Orderboken saknas – storleken kan inte avgöras.' };

  return { waiting, who, bias, plan: planEv, sizing };
}

/* ------------------------------------------------------------------ */
/* 7. Huvudfunktion: Brief                                             */
/* ------------------------------------------------------------------ */

function biasWord(dir) {
  return dir === 'upp' ? 'upp' : dir === 'ner' ? 'ner' : 'neutral';
}

/** Närmaste aktiva vägg på en sida (bid under priset / ask över). */
function nearestWall(walls, price, side) {
  let best = null;
  for (const w of Array.isArray(walls) ? walls : []) {
    if (!w || !isNum(w.price) || !isNum(w.usd) || w.usd <= 0) continue;
    if (w.status === 'dragen') continue;
    if (side === 'bid' ? !(w.price < price) : !(w.price > price)) continue;
    if (!best || Math.abs(w.price - price) < Math.abs(best.price - price)) best = w;
  }
  return best;
}

/** Målväggen för en kandidat: vägg strax bortom/före TP1 i vinstriktningen. */
function findTargetWall(cand, walls) {
  const wantSide = cand.dir === 'long' ? 'ask' : 'bid';
  let best = null;
  for (const w of Array.isArray(walls) ? walls : []) {
    if (!w || !isNum(w.price) || !isNum(w.usd) || w.usd <= 0) continue;
    if (w.side !== wantSide) continue;
    const beyond = cand.dir === 'long' ? w.price >= cand.tp1 * 0.9995 : w.price <= cand.tp1 * 1.0005;
    if (!beyond) continue;
    const dist = Math.abs(w.price - cand.tp1) / cand.tp1;
    if (dist > 0.006) continue;
    if (!best || dist < best.dist) best = { w, dist };
  }
  return best ? best.w : null;
}

/**
 * Bygger hela Beslut-panelen: lutning, scenarier, trade med checklista,
 * magnetskala, chips och självtest. Tål att allt är tomt (neutral Brief).
 *
 * Trade får två fält utöver SPEC-formen: `entryType` ('nu' när entry ligger
 * inom 0,35 % av priset, annars 'limit') och `entryDistPct` (signerat avstånd i
 * procent, + = över priset). Kandidater rangordnas med avståndsvikt (×1,5 nära,
 * ×0,7 över 1,2 %) så en agerbar trade vinner när en sådan finns.
 *
 * @param {{price?:number,candles?:Array,liq?:Object,walls?:Array,wf?:Object,
 *          market?:Object,flow?:Object,bookStats?:Object,profile?:Object,
 *          tfSec?:number,candidates?:{targets?:Array,studs?:Array}}} [input]
 * @returns {Object} Brief enligt SPEC 2
 */
export function buildBrief(input = {}) {
  const inp = input && typeof input === 'object' ? input : {};
  const cs = cleanCandles(inp.candles);
  const price = priceOf(inp, cs);
  const tfSec = isNum(inp.tfSec) && inp.tfSec > 0 ? inp.tfSec : 300;
  // Prognos, scenarier och självtest räknar alltid på 12 ljus. Läget styr bara
  // väntande ordrar (band), orderplanen (mål-tak, minRR, horisont) och horisonttexten.
  const horizonBars = 12;
  const preset = modeOf(inp.mode);
  const isSwing = preset.key === 'swing';
  const minutes = isSwing ? preset.horizonMin : Math.round((tfSec / 60) * horizonBars);
  const planBars = preset.horizonBars;
  const horizon = { minutes, text: horizonText(minutes) };
  const mode = {
    key: preset.key,
    label: preset.label,
    bandPct: preset.bandPct,
    tp1MaxPct: preset.tp1MaxPct,
    tp2MaxPct: preset.tp2MaxPct,
    horizonMin: minutes,
    horizonBars: planBars,
    minRR: preset.minRR,
    bigUsd: preset.bigUsd,
    tfSec,
    tf: svTf(tfSec),
  };

  const walls = (Array.isArray(inp.walls) ? inp.walls : []).filter(
    (w) => w && isNum(w.price) && isNum(w.usd) && w.usd > 0,
  );
  const liq = inp.liq && (Array.isArray(inp.liq.above) || Array.isArray(inp.liq.below)) ? inp.liq : null;
  const profile = inp.profile && isNum(inp.profile.poc) ? inp.profile : null;
  const market = inp.market && typeof inp.market === 'object' ? inp.market : null;
  const flow = inp.flow && typeof inp.flow === 'object' ? inp.flow : null;
  const bookStatsIn = inp.bookStats && typeof inp.bookStats === 'object' ? inp.bookStats : null;

  const levelCount = walls.length + (liq ? (liq.above || []).length + (liq.below || []).length : 0);
  const hasLevels = levelCount > 0 || (profile && isNum(profile.poc));
  const bt = backtestNearest(cs);

  const sourceNote =
    'Källor: OKX, Bybit, Kraken (orderbok) · likvidationszoner från volymproxy – grovt estimat';

  /* ---- Neutral Brief när data saknas ---- */
  if (!isNum(price) || price <= 0 || !hasLevels) {
    const nWaiting = waitingOrders({ price, walls, bandPct: preset.bandPct, bigUsd: preset.bigUsd });
    const nPlan = { orders: [], note: 'Ingen orderplan – data saknas.', nearest: null, count: 0, idle: null };
    const nWho = participants({});
    return {
      price: isNum(price) && price > 0 ? price : null,
      waiting: nWaiting,
      mode,
      evidence: evidenceLabels({ waiting: nWaiting, who: nWho, backtest: bt, plan: nPlan, hasBook: false, tp1MaxPct: preset.tp1MaxPct }),
      bias: {
        dir: 'neutral',
        conviction: 0,
        headline: 'Lutning: NEUTRAL 0 %',
        sentence: 'Data saknas ännu – inga nivåer att luta sig mot.',
        short: 'Kan inte avgöras – data saknas.',
        certainty: 'svag',
      },
      scenarios: [
        { key: 'up', label: 'Upp', prob: 33, target: null, distPct: 0 },
        { key: 'down', label: 'Ner', prob: 33, target: null, distPct: 0 },
        { key: 'chop', label: 'Sidledes', prob: 34, target: null, distPct: 0 },
      ],
      horizon,
      confidence: 1,
      trade: null,
      noTrade: 'Data saknas ännu – väntar på orderbok och ljus.',
      watch: null,
      ladder: { rows: [], nearestUp: null, nearestDown: null },
      plan: nPlan,
      who: nWho,
      chips: flatChips('Data saknas'),
      backtest: bt,
      notes: [
        'Data saknas ännu – väntar på orderbok och ljus.',
        sourceNote,
      ],
    };
  }

  /* ---- Konfluens + prognos ---- */
  const conf = confluence({
    candles: cs,
    market,
    bookStats: bookStatsIn,
    flow,
    wf: inp.wf,
    profile,
    price,
    walls,
    liq,
  });
  const fc = forecast({
    price,
    candles: cs,
    wf: inp.wf,
    walls,
    liq,
    market,
    flow,
    bookStats: bookStatsIn,
    profile,
    tfSec,
    horizonBars,
    conf,
  });

  const dir = fc.primary === 'up' ? 'upp' : fc.primary === 'down' ? 'ner' : 'neutral';
  const conviction =
    fc.primary === 'up'
      ? Math.round(fc.pUp * 100)
      : fc.primary === 'down'
        ? Math.round(fc.pDown * 100)
        : Math.round(fc.pChop * 100);

  const scenarioOf = (key, label, target, distPct, prob) => ({
    key,
    label,
    prob,
    target: target ? round1(target) : null,
    distPct: target ? round2(distPct) : 0,
  });

  const scenarios = [
    scenarioOf('up', 'Upp', fc.up?.price ?? null, fc.up ? fc.up.distPct : 0, Math.round(fc.pUp * 100)),
    scenarioOf('down', 'Ner', fc.down?.price ?? null, fc.down ? -fc.down.distPct : 0, Math.round(fc.pDown * 100)),
    scenarioOf('chop', 'Sidledes', null, 0, Math.round(fc.pChop * 100)),
  ];

  /* ---- Lutningens mening ---- */
  const bidWall = nearestWall(walls, price, 'bid');
  const askWall = nearestWall(walls, price, 'ask');
  // Neutral lutning: räkna chips på den sida som väger tyngst, så siffran blir meningsfull.
  const hotDir = dir !== 'neutral' ? dir : fc.pUp >= fc.pDown ? 'upp' : 'ner';
  // Chips använder 'up'/'down', bias använder 'upp'/'ner' – mappa innan räkning.
  const chipDir = hotDir === 'upp' ? 'up' : 'down';
  const signalCount = conf.chips.filter((c) => c.dir === chipDir).length;
  const part1 = bidWall
    ? `Närmaste köpvägg ${svPrice(bidWall.price)} lockar ${svDistPct(((price - bidWall.price) / price) * 100)} bort`
    : 'Ingen köpvägg nära';
  const part2 = askWall
    ? `säljväggen ${svPrice(askWall.price)} håller`
    : 'ingen säljvägg håller emot';
  let part3;
  if (dir === 'neutral') {
    part3 = `– signalerna delar sig (${signalCount} av 5 pekar ${biasWord(hotDir)}) – ingen tydlig lutning.`;
  } else if (signalCount >= 3) {
    part3 = `– ${signalCount} av 5 signaler pekar ${biasWord(dir)}.`;
  } else {
    // Konfluensen stödjer inte lutningen: säg det rakt ut i stället för att linda in det.
    part3 = `– men bara ${signalCount} av 5 signaler pekar ${biasWord(dir)}, så lutningen kommer från likviditeten och är svag.`;
  }
  const sentence = `${part1}, ${part2} ${part3}`;

  /* ---- Vem köper: valar, institutioner, retail ---- */
  const who = participants({
    price,
    book: inp.book,
    walls,
    flow,
    biasDir: dir,
    pUp: fc.pUp,
    pDown: fc.pDown,
  });

  const bias = {
    dir,
    conviction,
    headline: `Lutning: ${dir === 'upp' ? 'UPP' : dir === 'ner' ? 'NER' : 'NEUTRAL'} ${conviction} %`,
    sentence,
  };
  // Kort form för enkel vy: hur många signaler håller med lutningen?
  bias.certainty = biasCertainty(dir, conviction, signalCount);
  bias.short = biasShort(dir, bias.certainty, signalCount);

  /* ---- Konfidens 1–5 ---- */
  const confValue = 0.6 * Math.abs(fc.pUp - fc.pDown) + 0.4 * Math.abs(conf.score / 100);
  const confidence = confValue >= 0.5 ? 5 : confValue >= 0.36 ? 4 : confValue >= 0.24 ? 3 : confValue >= 0.12 ? 2 : 1;

  /* ---- Rekommenderad trade ---- */
  const candidates = inp.candidates && typeof inp.candidates === 'object' ? inp.candidates : {};
  const allCand = [
    ...(Array.isArray(candidates.targets) ? candidates.targets : []),
    ...(Array.isArray(candidates.studs) ? candidates.studs : []),
  ].filter(
    (c) =>
      c &&
      isNum(c.entry) &&
      c.entry > 0 &&
      isNum(c.sl) &&
      isNum(c.tp1) &&
      c.tp1 > 0 &&
      isNum(c.rr) &&
      (c.dir === 'long' || c.dir === 'short'),
  );

  const wantDir = dir === 'upp' ? 'long' : dir === 'ner' ? 'short' : null;
  const matching = allCand.filter((c) => !wantDir || c.dir === wantDir);

  let trade = null;
  let noTrade = null;
  // Bevakningskandidat när ingen trade är agerbar (entry mer än 1,2 % bort).
  let watch = null;

  /** Avstånd i procent till närmaste nivå på målsidan (long: över priset). */
  const nearestGoalPct = (d) => {
    if (!d) return null;
    const pts = [];
    for (const w of walls) if (isNum(w.price)) pts.push(w.price);
    if (liq) for (const z of [...(liq.above || []), ...(liq.below || [])]) if (isNum(z.price)) pts.push(z.price);
    let best = null;
    for (const pt of pts) {
      if (d === 'long' ? !(pt > price) : !(pt < price)) continue;
      const pct = (Math.abs(pt - price) / price) * 100;
      if (best === null || pct < best) best = pct;
    }
    return best;
  };

  if (matching.length === 0) {
    if (allCand.length === 0) {
      noTrade = 'Inget läge: underlag saknas (inga förslag på vägg eller zon just nu).';
    } else if (wantDir) {
      noTrade = `Inget läge: inga förslag i lutningens riktning (${biasWord(dir)} ${conviction} %) – för låg vinst mot risk eller för nära mål.`;
    } else {
      noTrade = 'Inget läge: signalerna är delade och inga förslag finns.';
    }
  } else {
    /**
     * Hård tier-delning på entryns avstånd från priset:
     *   A ≤ 0,35 % ("nu"), B ≤ 1,2 %, C resten.
     * Bästa kandidaten väljs i den lägsta icke-tomma tiern – finns en agerbar
     * trade ska den rekommenderas, även om en limit längre bort har högre R:R.
     * Inom tiern avgör poängen rr × kind × riktningsmatchning.
     */
    const tierOf = (entry) => {
      if (!isNum(entry) || !isNum(price) || price <= 0) return 2;
      const d = Math.abs(entry - price) / price;
      if (d <= 0.0035) return 0;
      if (d <= 0.012) return 1;
      return 2;
    };
    const scoreOf = (c) =>
      c.rr * (c.kind === 'mot-mål' ? 1.15 : 1.0) * (wantDir && c.dir === wantDir ? 1.2 : 1.0);
    const tier = Math.min(...matching.map((c) => tierOf(c.entry)));
    const best = matching
      .filter((c) => tierOf(c.entry) === tier)
      .sort((a, b) => scoreOf(b) - scoreOf(a))[0];
    const isLong = best.dir === 'long';
    const entry = round1(best.entry);
    const sl = round1(best.sl);
    const tp1 = round1(best.tp1);
    const tp2 = isNum(best.tp2) ? round1(best.tp2) : tp1;
    const rr = isNum(best.rr) ? round2(best.rr) : 0;
    const targetWall = findTargetWall({ ...best, entry, sl, tp1 }, walls);

    const distToTarget = targetWall
      ? Math.abs(targetWall.price - price) / price
      : Math.abs(tp1 - entry) / entry;

    // Entryns avstånd från priset: signerat (+ = över priset) i procent.
    const entryDist = isNum(price) && price > 0 ? (entry - price) / price : 0;
    const entryDistPct = round2(entryDist * 100);
    const entryType = Math.abs(entryDist) <= 0.0035 ? 'nu' : 'limit';

    const dirOk = dir === 'neutral' || (dir === 'upp' && isLong) || (dir === 'ner' && !isLong);
    const farOk = Math.abs(tp1 - entry) / entry >= 0.0015;
    const wallOk = !targetWall || targetWall.status !== 'dragen';
    const rrOk = rr >= 1.5;

    // Stark motvägg mellan entry och TP1?
    const oppSide = isLong ? 'ask' : 'bid';
    const wallUsd = targetWall ? targetWall.usd : 0;
    let blockUsd = 0;
    if (targetWall) {
      for (const w of walls) {
        if (!w || !isNum(w.price) || !isNum(w.usd) || w.status === 'dragen') continue;
        if (w.side !== oppSide || w === targetWall) continue;
        if (isLong ? !(w.price > entry && w.price < tp1) : !(w.price < entry && w.price > tp1)) continue;
        blockUsd = Math.max(blockUsd, w.usd);
      }
    }
    const clearOk = !targetWall || blockUsd < 0.6 * wallUsd;

    const checklist = [
      {
        ok: dirOk,
        text:
          dir === 'neutral'
            ? 'Riktning stämmer med lutningen (neutral)'
            : `Riktning stämmer med lutningen (${biasWord(dir)} ${conviction} %)`,
      },
      { ok: farOk, text: 'Målet ligger minst 0,15 % bort' },
      { ok: wallOk, text: 'Väggen är inte dragen (fejk)' },
      { ok: rrOk, text: 'Vinst mot risk minst 1,5' },
      { ok: clearOk, text: 'Ingen stark motvägg mellan ingång och mål 1' },
    ];

    // Entry långt bort: ingen kandidat inom 1,2 % fanns, så detta är en limit-order.
    // Då får checklistan en sjätte rad som säger att man ska vänta, inte jaga.
    if (entryType === 'limit' && Math.abs(entryDist) > 0.012) {
      checklist.push({
        ok: Math.abs(entryDistPct) <= 0.35,
        text: `Ingången ligger ${svDistPct(Math.abs(entryDistPct))} bort – lägg limitorder, jaga inte`,
      });
    }

    const what = targetWall ? (targetWall.side === 'bid' ? 'Köpvägg' : 'Säljvägg') : null;
    let why;
    if (best.kind === 'mot-mål') {
      why = targetWall
        ? `${what} ${svUsd(targetWall.usd)} på ${svPrice(targetWall.price)} ligger ${svDistPct(distToTarget * 100)} bort; mål 1 sätts före väggen med 0,05 % buffert.`
        : `Målet ligger ${svDistPct(distToTarget * 100)} bort; mål 1 sätts före målet med 0,05 % buffert.`;
    } else {
      // Studs: entry ligger vid en vägg i riktningens egen sida.
      const entrySide = isLong ? 'bid' : 'ask';
      let entryWall = null;
      for (const w of walls) {
        if (!w || !isNum(w.price) || !isNum(w.usd)) continue;
        if (w.side !== entrySide) continue;
        if (Math.abs(w.price - entry) / entry > 0.004) continue;
        if (!entryWall || Math.abs(w.price - entry) < Math.abs(entryWall.price - entry)) entryWall = w;
      }
      const entryWhat = entryWall ? (entrySide === 'bid' ? 'Köpvägg' : 'Säljvägg') : null;
      why = entryWall
        ? `${entryWhat} ${svUsd(entryWall.usd)} på ${svPrice(entryWall.price)}: ingång strax framför, stopp strax bakom väggen.`
        : `Ingång ${svPrice(entry)} vid väggen; stopp strax bakom.`;
    }

    // Limit-handel: priset står inte där entry ligger, så det måste sägas först.
    if (entryType === 'limit') {
      why = `Limitorder vid ${svPrice(entry)} (${svDistPct(Math.abs(entryDistPct))} bort) – priset måste komma dit först. ${why}`;
    }

    const baseLabel = svLabel(svText(best.label)) || `${isLong ? 'KÖP' : 'SÄLJ'} mot mål`;
    const label = entryType === 'limit' && !/^LIMITORDER\b/i.test(baseLabel) ? `LIMITORDER ${baseLabel}` : baseLabel;

    trade = {
      kind: best.kind === 'mot-mål' ? 'mot-mål' : 'studs',
      dir: best.dir,
      label,
      entryType,
      entryDistPct,
      entry,
      sl,
      tp1,
      tp2,
      rr,
      invalidation: `Stäng om ett ${svTf(tfSec)}-ljus stänger ${isLong ? 'under' : 'över'} ${svPrice(sl)}.`,
      checklist,
      why,
    };

    // Ingen agerbar trade: entry mer än 1,2 % bort. En limit så långt bort
    // motsäger ofta scenarierna, så vi lämnar trade tom och föreslår bevakning.
    if (Math.abs(entryDist) > 0.012) {
      const wDir = best.dir;
      const side = wDir === 'long' ? 'bid' : 'ask';
      let wWall = null;
      for (const w of walls) {
        if (!w || !isNum(w.price) || !isNum(w.usd)) continue;
        if (w.side !== side) continue;
        if (Math.abs(w.price - entry) / entry > 0.004) continue;
        if (!wWall || Math.abs(w.price - entry) < Math.abs(wWall.price - entry)) wWall = w;
      }
      const watchPrice = wWall ? round1(wWall.price) : entry;
      const what = wWall ? (side === 'bid' ? 'köpvägg' : 'säljvägg') : 'nivån';
      const watchText = wWall
        ? `Bevaka ${what} ${svPrice(watchPrice)} – ${wDir === 'long' ? 'KÖP' : 'SÄLJ'} där om priset ${wDir === 'long' ? 'faller' : 'stiger'} dit.`
        : `Bevaka ${svPrice(watchPrice)} – ${wDir === 'long' ? 'KÖP' : 'SÄLJ'} om priset kommer dit.`;
      watch = { price: watchPrice, dir: wDir, text: watchText };

      const goalPct = nearestGoalPct(wDir);
      const goalPart =
        goalPct == null
          ? ''
          : `närmaste mål ${wantDir ? 'i lutningens riktning ' : ''}ligger ${svDistPct(goalPct)} bort (för lite för vinst mot risk), `;
      const farLabel = wWall ? 'nästa vägg' : 'nästa nivå';
      noTrade = `Inget läge nu: ${goalPart}${farLabel} är ${svDistPct(Math.abs(entryDistPct))} bort. ${watchText}`;
      trade = null;
    }
  }

  /* ---- Magnetskala ---- */
  const lad = ladder({ price, walls, liq, profile, maxRows: 10 });

  /* ---- Orderplan: limitordrar att lägga innan priset kommer dit ---- */
  const plan = orderPlan({
    price,
    walls,
    liq,
    profile,
    scenarios,
    atrPct: market && isNum(market.atrPct) ? market.atrPct : 0,
    tfSec,
    horizonMin: minutes,
    expectedMovePct: fc.expectedMovePct,
    biasDir: dir,
    tp1MaxPct: preset.tp1MaxPct,
    tp2MaxPct: preset.tp2MaxPct,
    minRR: preset.minRR,
    levelRangePct: Math.max(3, preset.bandPct),
    excludeEntry: trade && isNum(trade.entry) ? trade.entry : null,
    maxOrders: 3,
    candles: cs,
    horizonBars: planBars,
  });

  /* ---- Fråga 1: var väntar ordrarna? ---- */
  const waiting = waitingOrders({ price, walls, bandPct: preset.bandPct, bigUsd: preset.bigUsd });
  const hasBook = !!(inp.book && ((inp.book.bids || []).length || (inp.book.asks || []).length));
  const evidence = evidenceLabels({ waiting, who, backtest: bt, plan, hasBook, tp1MaxPct: preset.tp1MaxPct });

  /* ---- Anteckningar ---- */
  const notes = [sourceNote];
  if (bt.samples < 20) notes.push('Självtestet har för få fall – siffran är bara en antydan.');
  else notes.push(`Självtest: närmaste nivå först ${svPct(bt.hitRate * 100)} – historik, inte en garanti.`);
  if (notes.length < 3) notes.push('Modellen väger väggar, zoner och mest handlade pris mot avstånd. Inget är en garanti.');

  return {
    price,
    mode,
    waiting,
    evidence,
    bias,
    scenarios,
    horizon,
    confidence,
    trade,
    noTrade,
    watch,
    ladder: lad,
    plan,
    who,
    chips: conf.chips,
    backtest: bt,
    notes: notes.slice(0, 3),
    // Additivt fält: ui.js läser brief.forecast.headline om det finns och
    // faller annars tillbaka på scenarierna. Alla fält är rena tal/strängar.
    forecast: {
      primary: fc.primary,
      headline: fc.headline,
      pUp: fc.pUp,
      pDown: fc.pDown,
      pChop: fc.pChop,
      horizonMin: fc.horizonMin,
      expectedMovePct: fc.expectedMovePct,
    },
  };
}

// ---------------------------------------------------------------------------
// Orderunderlag: text + JSON för användarens egen bot. Appen skickar aldrig order.
// Alla tal läses från brief.plan.orders[idx] och brief.mode – inga nya nivåer.
// ---------------------------------------------------------------------------

const TICKET_SYMBOL = 'BTC-USDT-SWAP';

/** Pris med exakt en decimal: 48440 -> "48 440,0". */
function svPrice1(p) {
  return isNum(p) ? svNum(Math.round(p * 10) / 10, 1) : null;
}

/** Signerad procent med två decimaler och riktigt minustecken: "+0,90 %", "−0,36 %". */
function svSignedPct2(v) {
  if (!isNum(v)) return null;
  const r = Math.round(v * 100) / 100;
  const sign = r > 0 ? '+' : r < 0 ? '−' : '';
  return `${sign}${svNum(Math.abs(r), 2)} %`;
}

/** Klockslag i svensk tid, "2026-12-07 10:57". Deterministiskt för given tidpunkt. */
function svClock(d) {
  try {
    const parts = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Europe/Stockholm', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(d);
    const g = (t) => (parts.find((x) => x.type === t) || {}).value;
    const out = `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}`;
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(out)) return out;
  } catch (_) { /* faller till UTC */ }
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

const pct2 = (a, b) => (isNum(a) && isNum(b) && b !== 0 ? Math.round(((a - b) / b) * 10000) / 100 : null);

/**
 * Bygger ett orderunderlag för planorder nr idx. Räknar inte om nivåer.
 * @param {object} brief  buildBrief-resultatet som panelen visar
 * @param {number} idx    index i brief.plan.orders
 * @param {{now?:string|number|Date}} [opts]
 * @returns {{ok:true, at:string, symbol:string, mode:object, side:string, sideWord:string, entry:number|null,
 *   tp1:number|null, tp2:number|null, stop:number|null, distPct:number|null, tp1Pct:number|null,
 *   stopPct:number|null, rr:number|null, validMin:number|null, wallUsd:number|null,
 *   tier:{key:string,label:string}|null, prob:number|null, samples:number|null, text:string, json:object}
 *   | {ok:false, reason:string}}
 */
export function orderTicket(brief, idx, opts = {}) {
  const orders = brief && brief.plan && Array.isArray(brief.plan.orders) ? brief.plan.orders : null;
  if (!orders || !orders.length) return { ok: false, reason: 'Ingen orderplan just nu – inget underlag att skapa.' };
  if (!Number.isInteger(idx) || idx < 0 || idx >= orders.length) {
    return { ok: false, reason: `Order nr ${isNum(idx) ? idx + 1 : '?'} finns inte i planen (${orders.length} ${orders.length === 1 ? 'order' : 'ordrar'}).` };
  }
  const o = orders[idx];
  if (!o || (o.dir !== 'long' && o.dir !== 'short')) return { ok: false, reason: 'Ordern saknar sida (köp eller sälj).' };
  if (!isNum(o.limit)) return { ok: false, reason: 'Ordern saknar limitpris.' };

  const nowIn = opts && opts.now != null ? opts.now : null;
  const d = nowIn != null ? new Date(nowIn) : new Date();
  if (Number.isNaN(d.getTime())) return { ok: false, reason: 'Ogiltig tidpunkt i opts.now.' };
  const at = typeof nowIn === 'string' ? nowIn : d.toISOString();

  const m = brief.mode || {};
  const mode = {
    key: typeof m.key === 'string' ? m.key : null,
    label: typeof m.label === 'string' ? m.label : null,
    tf: typeof m.tf === 'string' ? m.tf : null,
  };
  const num = (v) => (isNum(v) ? v : null);
  const side = o.dir;
  const isLong = side === 'long';
  const sideWord = isLong ? 'KÖP' : 'SÄLJ';
  const entry = o.limit;
  const tp1 = num(o.tp1);
  const tp2 = num(o.tp2);
  const stop = num(o.sl);
  const distPct = num(o.distPct);
  const tp1Pct = pct2(tp1, entry);
  const tp2Pct = pct2(tp2, entry);
  const stopPct = pct2(stop, entry);
  const rr = isNum(o.rr) && o.rr > 0 ? o.rr : null;
  const validMin = isNum(m.horizonMin) && m.horizonMin > 0 ? m.horizonMin : null;
  const wallUsd = isNum(o.wallUsd) && o.wallUsd > 0 ? o.wallUsd : null;
  const tier = wallUsd != null && o.tier && typeof o.tier.key === 'string' ? { key: o.tier.key, label: o.tier.label } : null;
  const reach = o.reach && typeof o.reach === 'object' ? o.reach : null;
  const prob = reach && isNum(reach.pct) ? reach.pct : null;
  const samples = reach && isNum(reach.samples) && reach.samples > 0 ? reach.samples : null;
  const hits = reach && isNum(reach.hits) ? reach.hits : null;
  const uncertainty = prob != null ? 'SANNOLIKT' : 'OKÄNT';

  const lines = [`ORDERUNDERLAG · ${TICKET_SYMBOL}`];
  const modeTxt = [mode.label ? `${mode.label}${mode.tf ? ` (${mode.tf})` : ''}` : null, validMin != null ? `giltig ~${svDuration(validMin)}` : null]
    .filter(Boolean).join(', ');
  if (modeTxt) lines.push(`Läge: ${modeTxt}`);
  lines.push(`Sida: ${sideWord}, limitpris ${svPrice1(entry)}`);
  if (tp1 != null) lines.push(`Ta vinst: ${svPrice1(tp1)}${tp1Pct != null ? ` (${svSignedPct2(tp1Pct)})` : ''}`);
  if (tp2 != null) lines.push(`Ta vinst 2: ${svPrice1(tp2)}${tp2Pct != null ? ` (${svSignedPct2(tp2Pct)})` : ''}`);
  if (stop != null) lines.push(`Stopp: ${svPrice1(stop)}${stopPct != null ? ` (${svSignedPct2(stopPct)})` : ''}`);
  if (rr != null) lines.push(`Risk/vinstdel: ${svNum(rr, 1)}:1`);
  const wallParts = [];
  if (wallUsd != null) wallParts.push(`Vägg: ${svUsd(wallUsd)}${tier ? ` (${tier.label})` : ''}`);
  if (prob != null) wallParts.push(`chans ${svPct(prob)}${hits != null && samples != null ? ` (${hits}/${samples} fönster)` : ''}`);
  if (wallParts.length) lines.push(wallParts.join(' · ').replace(/^chans/, 'Chans'));
  lines.push(prob != null ? 'Osäkerhet: SANNOLIKT, chansen är historik' : 'Osäkerhet: OKÄNT, för lite historik för en chans');
  lines.push(`Klocka: ${svClock(d)}`);
  lines.push('Ordern läggs av boten eller dig. Appen skickar bara underlaget.');
  const text = lines.join('\n');

  const json = {
    kind: 'liqmonitor.order.v1', at, symbol: TICKET_SYMBOL, mode, side, entry, tp1, tp2, stop,
    distPct, tp1Pct, stopPct, rr, validMin, wallUsd, tier, prob, samples, uncertainty,
  };
  return {
    ok: true, at, symbol: TICKET_SYMBOL, mode, side, sideWord, entry, tp1, tp2, stop,
    distPct, tp1Pct, stopPct, rr, validMin, wallUsd, tier, prob, samples, text, json,
  };
}
