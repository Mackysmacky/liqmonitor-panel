/**
 * liqmonitor – datalager
 * =======================
 * ES-modul, inga beroenden, ingen localStorage. Körs i webbläsaren.
 *
 * KÄLLOR (alla oberoende – en källa som failar får status "ej tillgänglig",
 * resten fortsätter):
 *   okx          candles (REST + WS business candle5m/1m/15m), OI (REST 30 s),
 *                books-full (REST 2 s), trades + liquidation-orders (WS public)
 *   binanceFut   depth-snapshot (REST 3 s, fapi) + aggTrade/forceOrder (WS fstream)
 *   binanceSpot  depth (REST 3 s, data-api.binance.vision)
 *   bybit        orderbook.1000 (WS, lokal bok) + publicTrade + allLiquidation (WS)
 *   kraken       Depth (REST 5 s)
 *
 * Kontrakt (se SPEC.md) – implementerat exakt:
 *   createFeeds({symbol, timeframe, onStatus}) -> feed-objekt med
 *   start/stop/setTimeframe/setBucket/setWhaleUsd/on/getStatus
 *   events: candles, candle, oiHistory, oi, book, trade, liq, status
 *
 * Antaganden om likvidationssida (verifierat mot officiell dokumentation):
 *   – Binance forceOrder: o.S === 'SELL'  => long likviderad (börsen säljer
 *     den tvångsstängda long-positionen). 'BUY' => short likviderad.
 *   – Bybit allLiquidation: S är POSITIONSSIDA. S === 'Buy' => long likviderad,
 *     S === 'Sell' => short likviderad (Bybit v5 docs, All Liquidation).
 *   – OKX liquidation-orders: side = orderns sida (buy = stänger short,
 *     sell = stänger long). Vi föredrar posSide när den är 'long'/'short'
 *     (hedge-läge) och faller annars tillbaka på side-enligt-ovan. Vid
 *     'net'-läge är side den enda ledtråden. sz är i KONTRAKT (0.01 BTC).
 */

const OKX_REST = 'https://www.okx.com';
// Port 8443 är på väg att pensioneras (OKX skickar notice code 64010), 443 är
// samma endpoint och fungerar. Vi använder 443 som primär.
const OKX_WS_PUBLIC = 'wss://ws.okx.com/ws/v5/public';
const OKX_WS_BUSINESS = 'wss://ws.okx.com/ws/v5/business';
const BINANCE_FAPI = 'https://fapi.binance.com';
const BINANCE_SPOT = 'https://data-api.binance.vision';
const BINANCE_WS = 'wss://fstream.binance.com/stream?streams=btcusdt@aggTrade/btcusdt@forceOrder';
const BYBIT_WS = 'wss://stream.bybit.com/v5/public/linear';
const KRAKEN_REST = 'https://api.kraken.com/0/public';

const INST_ID = 'BTC-USDT-SWAP';
const INST_FAMILY = 'BTC-USDT';
/** 1 kontrakt BTC-USDT-SWAP = 0.01 BTC (enligt spec). */
const CONTRACT_BTC = 0.01;
/** Bokdjup som skickas vidare: ±5 % från mid (kravet är minst ±3 %). */
const BOOK_RANGE = 0.05;

const TF_SEC = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600 };
/** OKX stavar om 1h till 1H både i REST (bar=) och i kanalnamnet (candle1H). */
const OKX_TF = { '1m': '1m', '5m': '5m', '15m': '15m', '1h': '1H' };
const okxTf = (tf) => OKX_TF[tf] || '5m';

/** Ignorera likvidationer äldre än så. OKX dumpar sin senaste historik när man
 *  prenumererar på liquidation-orders – de ska inte visas som "live". */
const LIQ_MAX_AGE_MS = 5 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* små verktyg                                                         */
/* ------------------------------------------------------------------ */

function num(v) {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : NaN;
}

function normTf(tf) {
  return TF_SEC[tf] ? tf : '5m';
}

function nowMs() {
  return Date.now();
}

/** Kort meddelandetext för status ("451", "HTTP 403", "nätverksfel" ...). */
function errMsg(e) {
  if (!e) return 'okänt fel';
  if (e.name === 'AbortError') return 'timeout';
  const m = e.message || String(e);
  return m.length > 120 ? m.slice(0, 117) + '...' : m;
}

/** fetch med timeout + JSON-parse. */
async function getJson(url, timeoutMs = 10000) {
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const t = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, {
      signal: ctrl ? ctrl.signal : undefined,
      // OKX/Kraken/Binance skickar CORS *; vi skickar inga cookies/credentials.
      credentials: 'omit',
      cache: 'no-store',
    });
    if (!res.ok) {
      const err = new Error('HTTP ' + res.status);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    if (t) clearTimeout(t);
  }
}

/* ------------------------------------------------------------------ */
/* WebSocket-klient med reconnect/backoff och keepalive                */
/* ------------------------------------------------------------------ */

class WsClient {
  /**
   * @param {object} cfg
   * @param {string} cfg.label
   * @param {string} cfg.url
   * @param {() => void} [cfg.onOpen]        anropas vid (åter)anslutning
   * @param {(data:any, raw:string) => void} [cfg.onMessage]
   * @param {(ok:boolean, msg?:string) => void} [cfg.onStatus]
   * @param {number} [cfg.pingMs]            keepalive-intervall
   * @param {() => any} [cfg.pingPayload]    returnerar det som ska skickas
   */
  constructor(cfg) {
    this.cfg = cfg;
    this.ws = null;
    this.stopped = true;
    this.attempt = 0;
    this.retryTimer = null;
    this.pingTimer = null;
    this.connectTimer = null;
    this.lastOkMs = 0;
  }

  open() {
    this.stopped = false;
    this._connect();
  }

  _connect() {
    if (this.stopped) return;
    const WS = globalThis.WebSocket;
    if (typeof WS !== 'function') {
      this.cfg.onStatus && this.cfg.onStatus(false, 'WebSocket saknas');
      return;
    }
    let ws;
    try {
      ws = new WS(this.cfg.url);
    } catch (e) {
      this._scheduleReconnect(errMsg(e));
      return;
    }
    this.ws = ws;

    // Hängande anslutningsförsök (brandvägg som sväljer SYN) ska inte blockera
    // forever – ge upp efter 12 s och försök igen.
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.ws !== ws || ws.readyState !== 0) return;
      this.ws = null;
      try {
        ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
        ws.close();
      } catch (_) {}
      this._scheduleReconnect('timeout vid anslutning');
    }, 12000);

    ws.onopen = () => {
      if (this.connectTimer) {
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
      if (this.stopped) return;
      this.attempt = 0;
      try {
        this.cfg.onOpen && this.cfg.onOpen();
      } catch (_) {}
      this._startPing();
    };

    ws.onmessage = (ev) => {
      if (this.stopped) return;
      const raw = typeof ev.data === 'string' ? ev.data : '';
      let data = null;
      if (raw && (raw[0] === '{' || raw[0] === '[')) {
        try {
          data = JSON.parse(raw);
        } catch (_) {
          data = null;
        }
      }
      // All data räknas som livstecken; källspecifik bedömning sker i handlern.
      this.lastOkMs = nowMs();
      try {
        this.cfg.onMessage && this.cfg.onMessage(data, raw);
      } catch (e) {
        // Ett trasigt meddelande får aldrig döda socketen.
        console.warn('[feeds] ws handler', this.cfg.label, e);
      }
    };

    ws.onerror = () => {
      // onclose följer alltid efter; hantera reconnect där.
    };

    ws.onclose = () => {
      if (this.connectTimer) {
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
      this._stopPing();
      this.ws = null;
      if (this.stopped) return;
      this._scheduleReconnect('anslutning stängd');
    };
  }

  _scheduleReconnect(msg) {
    if (this.stopped) return;
    this.cfg.onStatus && this.cfg.onStatus(false, msg || 'frånkopplad');
    this.attempt = Math.min(this.attempt + 1, 6);
    const base = Math.min(30000, 700 * Math.pow(2, this.attempt));
    const delay = base + Math.floor(Math.random() * 400);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this._connect();
    }, delay);
  }

  send(obj) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
      return true;
    }
    return false;
  }

  _startPing() {
    this._stopPing();
    if (!this.cfg.pingMs) return;
    this.pingTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== 1) return;
      // Tyst socket (inget svar på 2 pingar) => tvinga reconnect.
      if (this.lastOkMs && nowMs() - this.lastOkMs > this.cfg.pingMs * 3) {
        this.close('tyst socket');
        return;
      }
      try {
        const p = this.cfg.pingPayload ? this.cfg.pingPayload() : 'ping';
        if (p !== undefined && p !== null) this.ws.send(typeof p === 'string' ? p : JSON.stringify(p));
      } catch (_) {}
    }, this.cfg.pingMs);
  }

  _stopPing() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  /** Stäng ner (ingen reconnect). */
  close(reason) {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    this._stopPing();
    if (reason) this.cfg.onStatus && this.cfg.onStatus(false, reason);
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
        ws.close();
      } catch (_) {}
    }
  }

  /** Tvinga ny anslutning (t.ex. vid sekvensglapp i lokal bok). */
  reconnect(reason) {
    const ws = this.ws;
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    this._stopPing();
    this.ws = null;
    if (ws) {
      try {
        ws.onclose = null;
        ws.close();
      } catch (_) {}
    }
    this.cfg.onStatus && this.cfg.onStatus(false, reason || 'synkar om');
    // Liten fördröjning så vi inte hamrar servern.
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this._connect();
    }, 1200);
  }
}

/* ------------------------------------------------------------------ */
/* createFeeds                                                         */
/* ------------------------------------------------------------------ */

export function createFeeds(opts = {}) {
  const symbol = String(opts.symbol || 'BTC').toUpperCase();
  const onStatusCb = typeof opts.onStatus === 'function' ? opts.onStatus : null;

  let timeframe = normTf(opts.timeframe);
  let bucketSize = 10;
  let whaleUsd = 250000;

  let started = false;
  let stopped = false; // satt av stop(), hindrar sena emits
  const timers = [];
  const wsClients = [];

  /* ---------------- event emitter ---------------- */

  const handlers = new Map();

  function on(event, fn) {
    if (typeof fn !== 'function') return () => {};
    if (!handlers.has(event)) handlers.set(event, new Set());
    handlers.get(event).add(fn);
    return () => off(event, fn);
  }

  function off(event, fn) {
    const set = handlers.get(event);
    if (set) set.delete(fn);
  }

  function emit(event, payload) {
    if (stopped) return;
    const set = handlers.get(event);
    if (!set || !set.size) return;
    for (const fn of Array.from(set)) {
      try {
        fn(payload);
      } catch (e) {
        console.warn('[feeds] handler för "' + event + '" kastade', e);
      }
    }
  }

  /* ---------------- status ---------------- */

  const STATUS_KEYS = ['okx', 'binanceFut', 'binanceSpot', 'bybit', 'kraken'];

  // En källa består av flera delströmmar (REST/WS). ok = alla delar ok,
  // msg = vilka delar som failar. På så vis döljs inte en död candle-WS av
  // att REST-boken fortfarande fungerar.
  const mkPart = () => ({ ok: false, msg: '', fails: 0, seen: false });
  const parts = {
    okx: {
      candles: mkPart(), // REST-historik
      oi: mkPart(), // OI nu (30 s) + OI-historik
      book: mkPart(), // books-full (2 s)
      wsPublic: mkPart(), // trades + liquidation-orders
      wsCandle: mkPart(), // candle5m/1m/15m
    },
    binanceFut: { rest: mkPart(), ws: mkPart() },
    binanceSpot: { rest: mkPart() },
    bybit: { ws: mkPart() },
    kraken: { rest: mkPart() },
  };

  const lastOkMs = {};
  for (const k of STATUS_KEYS) lastOkMs[k] = 0;

  let statusQueued = false;
  let lastStatusSig = '';
  let lastStatusEmitMs = 0;

  /** Sätt status för en delström. ok=false kräver två fel i rad om delen
   *  redan var ok (transient nätbrus ska inte färga pricken röd). */
  function setPart(key, part, ok, msg, immediate) {
    const p = parts[key] && parts[key][part];
    if (!p) return;
    if (ok) {
      p.seen = true;
      p.fails = 0;
      if (!p.ok || p.msg) {
        p.ok = true;
        p.msg = '';
      }
      lastOkMs[key] = nowMs();
      queueStatus();
      return;
    }
    p.fails++;
    if (p.ok && !immediate && p.fails < 2) return; // vänta på nästa fel
    p.seen = true;
    p.ok = false;
    p.msg = msg || 'fel';
    queueStatus();
  }

  function statusSnapshot() {
    const out = {};
    for (const key of STATUS_KEYS) {
      const ps = parts[key];
      let ok = true;
      let started = false;
      const fails = [];
      for (const name of Object.keys(ps)) {
        const p = ps[name];
        if (p.seen) started = true;
        if (!p.ok) {
          ok = false;
          fails.push(p.msg ? name + ': ' + p.msg : name + ': ej ansluten');
        }
      }
      let msg = '';
      if (!ok) msg = started ? fails.join('; ') : 'startar';
      out[key] = { ok, lastTs: lastOkMs[key], msg };
    }
    return out;
  }

  /** Signatur för ok/msg (lastTs ignoreras medvetet). */
  function statusSig(map) {
    return Object.keys(map)
      .map((k) => k + ':' + (map[k].ok ? 1 : 0) + ':' + map[k].msg)
      .join('|');
  }

  function queueStatus() {
    if (statusQueued) return;
    statusQueued = true;
    Promise.resolve().then(() => {
      statusQueued = false;
      if (stopped) return;
      const map = statusSnapshot();
      // Signaturen bryr sig bara om ok/msg – lastTs tickar vid varje lyckad
      // poll och ska inte ge ett status-event varje gång.
      const sig = statusSig(map);
      const t = nowMs();
      if (sig === lastStatusSig && t - lastStatusEmitMs < 5000) return;
      lastStatusSig = sig;
      lastStatusEmitMs = t;
      emit('status', map);
      if (onStatusCb) {
        try {
          onStatusCb(map);
        } catch (_) {}
      }
    });
  }

  /* ---------------- rate-limit-skydd ---------------- */

  // Publika REST-endpoints har hårda vikttak (Binance spot depth 5000 väger
  // tungt). Vid 418/429/"too many requests" pausar vi källan en stund i
  // stället för att hamra och riskera längre IP-ban.
  const pausedUntil = { okx: 0, binanceSpot: 0, binanceFut: 0, kraken: 0 };

  function isPaused(key) {
    return (pausedUntil[key] || 0) > nowMs();
  }

  function handleRateLimit(key, e) {
    const status = e && e.status;
    const msg = String((e && e.message) || '');
    const code = e && e.code;
    const limited =
      status === 429 ||
      status === 418 ||
      code === '50011' ||
      code === '50013' ||
      /rate limit|too many|ratelimit/i.test(msg) ||
      /EAPI:Rate limit/i.test(msg);
    if (!limited) return false;
    // 418 = Binance IP-ban -> längre paus.
    const pauseMs = status === 418 ? 60000 : 20000;
    pausedUntil[key] = nowMs() + pauseMs;
    return true;
  }

  /* ---------------- state ---------------- */

  /** @type {{time:number,open:number,high:number,low:number,close:number,volume:number}[]} */
  let candles = [];
  let candlesLoadedMs = 0;

  let oiHistory = [];

  let lastMid = NaN;

  // Bok per källa: [pris, usd][] – redan omräknat till USD.
  const bookSrc = {
    okx: { bids: [], asks: [], ts: 0 },
    binanceFut: { bids: [], asks: [], ts: 0 },
    binanceSpot: { bids: [], asks: [], ts: 0 },
    bybit: { bids: [], asks: [], ts: 0 },
    kraken: { bids: [], asks: [], ts: 0 },
  };
  // Bybit hålls som lokal pris->storlek-bok (BTC) pga delta-ström.
  const bybitBook = { bids: new Map(), asks: new Map(), ts: 0, dirty: true };

  let bookDirty = false;
  let lastBookEmitMs = 0;

  /* ---------------- candles ---------------- */

  function parseCandleRow(row) {
    // [ts, o, h, l, c, vol(kontrakt), volCcy(BTC), volCcyQuote, confirm]
    const volBtc = num(row[6]);
    const volContracts = num(row[5]);
    const volume = Number.isFinite(volBtc) ? volBtc : volContracts * CONTRACT_BTC;
    return {
      time: Math.floor(num(row[0]) / 1000),
      open: num(row[1]),
      high: num(row[2]),
      low: num(row[3]),
      close: num(row[4]),
      volume: Number.isFinite(volume) ? volume : 0,
    };
  }

  async function loadCandles() {
    if (isPaused('okx')) return;
    try {
      const url =
        OKX_REST +
        '/api/v5/market/candles?instId=' +
        INST_ID +
        '&bar=' +
        okxTf(timeframe) +
        '&limit=300';
      const j = await getJson(url, 12000);
      if (stopped) return;
      if (!j || j.code !== '0' || !Array.isArray(j.data)) {
        const err = new Error((j && j.msg) || 'OKX candles: oväntat svar');
        if (j && j.code) err.code = j.code;
        throw err;
      }
      const rows = j.data.map(parseCandleRow).filter((c) => Number.isFinite(c.close));
      // OKX ger nyast först -> stigande tid.
      const list = rows.reverse();
      // Dedupe på tid.
      const clean = [];
      for (const c of list) {
        if (clean.length && c.time <= clean[clean.length - 1].time) {
          if (c.time === clean[clean.length - 1].time) clean[clean.length - 1] = c;
          continue;
        }
        clean.push(c);
      }
      candles = clean;
      candlesLoadedMs = nowMs();
      setPart('okx', 'candles', true);
      emit('candles', candles);
    } catch (e) {
      const rl = handleRateLimit('okx', e);
      setPart('okx', 'candles', false, errMsg(e) + (rl ? ' (rate limit, pausar)' : ''));
    }
  }

  function applyLiveCandle(c) {
    if (!Number.isFinite(c.close) || !Number.isFinite(c.time)) return;
    if (!candles.length) {
      candles = [c];
      emit('candle', { ...c });
      return;
    }
    const last = candles[candles.length - 1];
    if (c.time === last.time) {
      last.open = c.open;
      last.high = c.high;
      last.low = c.low;
      last.close = c.close;
      last.volume = c.volume;
      emit('candle', { ...last });
    } else if (c.time > last.time) {
      candles.push(c);
      if (candles.length > 1500) candles.splice(0, candles.length - 1500);
      emit('candle', { ...c });
    }
    // c.time < last.time: gammal/outhämtad candle – ignorera.
    if (c.time > candlesLoadedMs / 1000) candlesLoadedMs = nowMs();
  }

  /* ---------------- OI ---------------- */

  function tfPeriodForOi() {
    // rubik stödjer 5m/1H/4H/1D. 1m saknas -> använd 5m (enligt spec).
    return timeframe === '1m' ? '5m' : timeframe === '1h' ? '1H' : timeframe;
  }

  // OI-historik: kedja av källor. OKX rubik saknar CORS i webbläsare, därför reserv:
  // Binance futures -> Bybit -> volymbaserad proxy (ESTIMAT). Listan får .source.
  let oiHistorySource = 'ingen';

  function finishOi(list, source) {
    list.sort((a, b) => a.time - b.time);
    list.source = source;
    oiHistory = list;
    oiHistorySource = source;
    emit('oiHistory', oiHistory);
  }

  async function oiFromOkx() {
    const url = OKX_REST + '/api/v5/rubik/stat/contracts/open-interest-history?instId=' +
      INST_ID + '&period=' + tfPeriodForOi() + '&limit=288';
    const j = await getJson(url, 10000);
    if (!j || j.code !== '0' || !Array.isArray(j.data) || !j.data.length) throw new Error('OKX OI-historik: tomt');
    // [ts, oi(kontrakt), oiCcy(BTC), oiUsd]
    return j.data.map((r) => ({ time: Math.floor(num(r[0]) / 1000), oiUsd: num(r[3]), oiBtc: num(r[2]) }))
      .filter((p) => Number.isFinite(p.time) && Number.isFinite(p.oiUsd));
  }

  async function oiFromBinance() {
    const url = BINANCE_FAPI + '/futures/data/openInterestHist?symbol=BTCUSDT&period=' + tfPeriodForOi() + '&limit=500';
    const j = await getJson(url, 10000);
    if (!Array.isArray(j) || !j.length) throw new Error('Binance OI-historik: tomt');
    return j.map((r) => ({ time: Math.floor(num(r.timestamp) / 1000), oiUsd: num(r.sumOpenInterestValue), oiBtc: num(r.sumOpenInterest) }))
      .filter((p) => Number.isFinite(p.time) && Number.isFinite(p.oiUsd));
  }

  async function oiFromBybit() {
    const iv = tfPeriodForOi() === '15m' ? '15min' : '5min';
    const url = 'https://api.bybit.com/v5/market/open-interest?category=linear&symbol=BTCUSDT&intervalTime=' + iv + '&limit=200';
    const j = await getJson(url, 10000);
    const rows = j && j.retCode === 0 && j.result && Array.isArray(j.result.list) ? j.result.list : null;
    if (!rows || !rows.length) throw new Error('Bybit OI-historik: tomt');
    // openInterest i BTC -> USD via närmaste candle-close.
    const closeAt = (t) => {
      let best = null;
      for (const c of candles) { if (c.time <= t) best = c; else break; }
      return best ? best.close : (Number.isFinite(lastMid) ? lastMid : NaN);
    };
    return rows.map((r) => {
      const time = Math.floor(num(r.timestamp) / 1000);
      const oiBtc = num(r.openInterest);
      return { time, oiBtc, oiUsd: oiBtc * closeAt(time) };
    }).filter((p) => Number.isFinite(p.time) && Number.isFinite(p.oiUsd));
  }

  function oiProxyFromCandles() {
    // ESTIMAT: antar att ~15 % av omsatt volym är nyöppnade positioner, inga stängningar.
    const list = [];
    let acc = 0;
    for (const c of candles) {
      acc += 0.15 * c.volume * ((c.high + c.low + c.close) / 3);
      list.push({ time: c.time, oiUsd: acc, oiBtc: NaN });
    }
    return list;
  }

  async function loadOiHistory() {
    const tries = [['okx', oiFromOkx], ['binanceFut', oiFromBinance], ['bybit', oiFromBybit]];
    const errs = [];
    for (const [src, fn] of tries) {
      try {
        const list = await fn();
        if (stopped) return;
        if (list.length >= 10) {
          finishOi(list, src);
          setPart('okx', 'oi', true);
          return;
        }
        errs.push(src + ': för lite data');
      } catch (e) {
        errs.push(src + ': ' + errMsg(e));
      }
    }
    if (stopped) return;
    if (!candles.length) await loadCandles();
    finishOi(oiProxyFromCandles(), 'proxy');
    // OI-pricken ska inte bli röd bara för att historiken kommer från proxy.
    setPart('okx', 'oi', true);
    if (typeof console !== 'undefined') console.info('[feeds] OI-historik via volymproxy:', errs.join(' | '));
  }

  async function pollOi() {
    if (isPaused('okx')) return;
    try {
      const url =
        OKX_REST + '/api/v5/public/open-interest?instType=SWAP&instId=' + INST_ID;
      const j = await getJson(url, 10000);
      if (stopped) return;
      const d = j && j.code === '0' && Array.isArray(j.data) ? j.data[0] : null;
      if (!d) {
        const err = new Error((j && j.msg) || 'OKX OI: tomt svar');
        if (j && j.code) err.code = j.code;
        throw err;
      }
      setPart('okx', 'oi', true);
      emit('oi', {
        time: Math.floor(num(d.ts) / 1000),
        oiUsd: num(d.oiUsd),
        oiBtc: num(d.oiCcy),
      });
    } catch (e) {
      const rl = handleRateLimit('okx', e);
      setPart('okx', 'oi', false, errMsg(e) + (rl ? ' (rate limit, pausar)' : ''));
    }
  }

  /* ---------------- order book: OKX (REST) ---------------- */

  function setBookFromRows(key, bidRows, askRows, contractMultiplier) {
    const bids = [];
    const asks = [];
    for (const r of bidRows || []) {
      const p = num(r[0]);
      const sz = num(r[1]);
      if (!Number.isFinite(p) || !Number.isFinite(sz) || sz <= 0) continue;
      bids.push([p, sz * contractMultiplier * p]);
    }
    for (const r of askRows || []) {
      const p = num(r[0]);
      const sz = num(r[1]);
      if (!Number.isFinite(p) || !Number.isFinite(sz) || sz <= 0) continue;
      asks.push([p, sz * contractMultiplier * p]);
    }
    bids.sort((a, b) => b[0] - a[0]);
    asks.sort((a, b) => a[0] - b[0]);
    const src = bookSrc[key];
    src.bids = bids;
    src.asks = asks;
    src.ts = nowMs();
  }

  async function pollOkxBook() {
    if (isPaused('okx')) return;
    try {
      const url = OKX_REST + '/api/v5/market/books-full?instId=' + INST_ID + '&sz=5000';
      const j = await getJson(url, 12000);
      if (stopped) return;
      const d = j && j.code === '0' && Array.isArray(j.data) ? j.data[0] : null;
      if (!d) {
        const err = new Error((j && j.msg) || 'OKX books-full: tomt svar');
        if (j && j.code) err.code = j.code;
        throw err;
      }
      setBookFromRows('okx', d.bids, d.asks, CONTRACT_BTC);
      if (bookSrc.okx.bids.length && bookSrc.okx.asks.length) {
        lastMid = (bookSrc.okx.bids[0][0] + bookSrc.okx.asks[0][0]) / 2;
      }
      setPart('okx', 'book', true);
      bookDirty = true;
    } catch (e) {
      const rl = handleRateLimit('okx', e);
      setPart('okx', 'book', false, errMsg(e) + (rl ? ' (rate limit, pausar)' : ''));
    }
  }

  /* ---------------- order book: Binance spot / futures (REST) ---------------- */

  async function pollBinanceSpotBook() {
    if (isPaused('binanceSpot')) return;
    try {
      const url = BINANCE_SPOT + '/api/v3/depth?symbol=BTCUSDT&limit=5000';
      const j = await getJson(url, 12000);
      if (stopped) return;
      if (!j || !Array.isArray(j.bids) || !Array.isArray(j.asks)) {
        throw new Error((j && j.msg) || 'Binance spot depth: oväntat svar');
      }
      // qty är i BTC -> usd = qty * pris (multiplier 1).
      setBookFromRows('binanceSpot', j.bids, j.asks, 1);
      setPart('binanceSpot', 'rest', true);
      bookDirty = true;
    } catch (e) {
      const rl = handleRateLimit('binanceSpot', e);
      setPart('binanceSpot', 'rest', false, errMsg(e) + (rl ? ' (rate limit, pausar)' : ''));
    }
  }

  async function pollBinanceFutBook() {
    if (isPaused('binanceFut')) return;
    try {
      const url = BINANCE_FAPI + '/fapi/v1/depth?symbol=BTCUSDT&limit=1000';
      const j = await getJson(url, 12000);
      if (stopped) return;
      if (!j || !Array.isArray(j.bids) || !Array.isArray(j.asks)) {
        throw new Error((j && j.msg) || 'Binance futures depth: oväntat svar');
      }
      setBookFromRows('binanceFut', j.bids, j.asks, 1);
      setPart('binanceFut', 'rest', true);
      bookDirty = true;
    } catch (e) {
      // 451/403 = geoblock. Ska bara bli "ej tillgänglig".
      const rl = handleRateLimit('binanceFut', e);
      setPart('binanceFut', 'rest', false, errMsg(e) + (rl ? ' (rate limit, pausar)' : ''));
    }
  }

  /* ---------------- order book: Kraken (REST) ---------------- */

  async function pollKrakenBook() {
    if (isPaused('kraken')) return;
    try {
      const url = KRAKEN_REST + '/Depth?pair=XBTUSD&count=500';
      const j = await getJson(url, 12000);
      if (stopped) return;
      // Kraken svarar {"error":[],"result":{...}} vid lyckat anrop – tom array
      // är truthy i JS, så vi måste kolla längden.
      if (!j || (Array.isArray(j.error) && j.error.length)) {
        const msg = j && Array.isArray(j.error) && j.error.length ? String(j.error[0]) : 'Kraken: tomt svar';
        throw new Error(msg);
      }
      const result = j.result || {};
      const pairKey = Object.keys(result).find((k) => k !== 'last');
      const d = pairKey ? result[pairKey] : null;
      if (!d) throw new Error('Kraken: ingen boksida i svaret');
      setBookFromRows('kraken', d.bids, d.asks, 1);
      setPart('kraken', 'rest', true);
      bookDirty = true;
    } catch (e) {
      const rl = handleRateLimit('kraken', e);
      setPart('kraken', 'rest', false, errMsg(e) + (rl ? ' (rate limit, pausar)' : ''));
    }
  }

  /* ---------------- order book: Bybit (WS, lokal bok) ---------------- */

  function bybitApply(data, isSnapshot) {
    if (!data) return;
    if (isSnapshot) {
      bybitBook.bids = new Map();
      bybitBook.asks = new Map();
    }
    const apply = (rows, map) => {
      if (!Array.isArray(rows)) return;
      for (const r of rows) {
        const p = num(r[0]);
        const sz = num(r[1]);
        if (!Number.isFinite(p) || !Number.isFinite(sz)) continue;
        if (sz <= 0) map.delete(p);
        else map.set(p, sz);
      }
    };
    apply(data.b, bybitBook.bids);
    apply(data.a, bybitBook.asks);
    bybitBook.ts = nowMs();
    bybitBook.dirty = true;
    bookDirty = true;
  }

  function bybitDerive() {
    const bids = [];
    for (const [p, sz] of bybitBook.bids) bids.push([p, sz * p]);
    bids.sort((a, b) => b[0] - a[0]);
    const asks = [];
    for (const [p, sz] of bybitBook.asks) asks.push([p, sz * p]);
    asks.sort((a, b) => a[0] - b[0]);
    bookSrc.bybit.bids = bids;
    bookSrc.bybit.asks = asks;
    bookSrc.bybit.ts = bybitBook.ts;
    bybitBook.dirty = false;
  }

  /* ---------------- sammanslagen bok ---------------- */

  function rebuildBook() {
    const mid = lastMid;
    if (!Number.isFinite(mid) || mid <= 0) return null;
    const bs = bucketSize > 0 ? bucketSize : 10;
    const span = mid * BOOK_RANGE;
    const lo = mid - span;
    const hi = mid + span;

    const bidMap = new Map();
    const askMap = new Map();

    const addLevels = (exKey, levels, map, isBid) => {
      for (let i = 0; i < levels.length; i++) {
        const p = levels[i][0];
        const usd = levels[i][1];
        if (!(p >= lo && p <= hi) || !(usd > 0)) continue;
        const rawPrice = isBid ? Math.floor(p / bs) * bs : Math.ceil(p / bs) * bs;
        const price = Math.round(rawPrice * 100) / 100;
        let lvl = map.get(price);
        if (!lvl) {
          lvl = { price, usd: 0, byEx: {} };
          map.set(price, lvl);
        }
        lvl.usd += usd;
        lvl.byEx[exKey] = (lvl.byEx[exKey] || 0) + usd;
      }
    };

    if (bybitBook.dirty) bybitDerive();

    for (const key of Object.keys(bookSrc)) {
      addLevels(key, bookSrc[key].bids, bidMap, true);
      addLevels(key, bookSrc[key].asks, askMap, false);
    }

    const bids = Array.from(bidMap.values()).sort((a, b) => b.price - a.price);
    const asks = Array.from(askMap.values()).sort((a, b) => a.price - b.price);
    if (!bids.length && !asks.length) return null;
    return { ts: nowMs(), mid, bids, asks };
  }

  function emitBook(force) {
    if (!bookDirty && !force) return;
    const t = nowMs();
    if (!force && t - lastBookEmitMs < 1000) return;
    const book = rebuildBook();
    if (!book) return;
    bookDirty = false;
    lastBookEmitMs = t;
    emit('book', book);
  }

  /* ---------------- trollhaj-trades ---------------- */

  function emitTrade(ex, side, price, usd, ts) {
    if (!(usd >= whaleUsd)) return;
    emit('trade', { ts: ts || nowMs(), ex, side, price, usd });
  }

  // Dedupe: samma likvidation kan komma i flera pushar (OKX aggregerar per
  // instrument och kan repetera detaljer).
  const recentLiq = new Map();

  function emitLiq(ex, side, price, usd, ts) {
    if (!(usd > 0) || !Number.isFinite(price)) return;
    const t = ts || nowMs();
    if (t < nowMs() - LIQ_MAX_AGE_MS) return;
    const key = ex + '|' + t + '|' + price + '|' + Math.round(usd);
    if (recentLiq.has(key)) return;
    if (recentLiq.size > 3000) recentLiq.clear();
    recentLiq.set(key, t);
    emit('liq', { ts: t, ex, side, price, usd });
  }

  /* ---------------- OKX WS public: trades + liquidation-orders ---------------- */

  const okxPublicWs = new WsClient({
    label: 'okx-public',
    url: OKX_WS_PUBLIC,
    pingMs: 25000,
    pingPayload: () => 'ping',
    onOpen() {
      okxPublicWs.send({
        op: 'subscribe',
        args: [
          { channel: 'trades', instId: INST_ID },
          { channel: 'liquidation-orders', instType: 'SWAP' },
        ],
      });
    },
    onStatus(ok, msg) {
      setPart('okx', 'wsPublic', ok, msg || 'frånkopplad', true);
    },
    onMessage(data, raw) {
      if (raw === 'pong') return;
      if (!data) return;
      if (data.event === 'error') {
        setPart('okx', 'wsPublic', false, data.msg || data.code || 'fel', true);
        return;
      }
      if (data.event) return; // subscribe/notice/pong
      const ch = data.arg && data.arg.channel;
      if (ch === 'trades') {
        setPart('okx', 'wsPublic', true);
        const rows = data.data || [];
        for (const t of rows) {
          if (t.instId && t.instId !== INST_ID) continue;
          const px = num(t.px);
          const sz = num(t.sz); // kontrakt
          if (!Number.isFinite(px) || !Number.isFinite(sz)) continue;
          const usd = sz * CONTRACT_BTC * px;
          // OKX trades: side är taker-sidan.
          emitTrade('okx', t.side === 'sell' ? 'sell' : 'buy', px, usd, num(t.ts));
        }
      } else if (ch === 'liquidation-orders') {
        setPart('okx', 'wsPublic', true);
        for (const item of data.data || []) {
          const inst = item.instId || '';
          const fam = item.instFamily || item.uly || '';
          if (inst !== INST_ID && fam !== INST_FAMILY) continue;
          for (const d of item.details || []) {
            const px = num(d.bkPx);
            const sz = num(d.sz); // kontrakt
            if (!Number.isFinite(px) || !Number.isFinite(sz)) continue;
            // posSide är auktoritativ i hedge-läge. I net-läge: side 'sell'
            // stänger en long, 'buy' stänger en short.
            let side;
            if (d.posSide === 'long') side = 'long';
            else if (d.posSide === 'short') side = 'short';
            else side = d.side === 'sell' ? 'long' : 'short';
            emitLiq('okx', side, px, sz * CONTRACT_BTC * px, num(d.ts));
          }
        }
      }
    },
  });

  /* ---------------- OKX WS business: candles ---------------- */

  let okxCandleChannel = 'candle' + okxTf(timeframe);

  const okxBusinessWs = new WsClient({
    label: 'okx-business',
    url: OKX_WS_BUSINESS,
    pingMs: 25000,
    pingPayload: () => 'ping',
    onOpen() {
      okxBusinessWs.send({
        op: 'subscribe',
        args: [{ channel: okxCandleChannel, instId: INST_ID }],
      });
    },
    onStatus(ok, msg) {
      setPart('okx', 'wsCandle', ok, msg || 'frånkopplad', true);
    },
    onMessage(data, raw) {
      if (raw === 'pong') return;
      if (!data) return;
      if (data.event === 'error') {
        setPart('okx', 'wsCandle', false, data.msg || data.code || 'fel', true);
        return;
      }
      if (data.event) return;
      const ch = data.arg && data.arg.channel;
      if (!ch || ch.indexOf('candle') !== 0) return;
      // Ignorera pushar för en kanal vi inte längre prenumererar på (efter tf-byte).
      if (ch !== okxCandleChannel) return;
      setPart('okx', 'wsCandle', true);
      for (const row of data.data || []) {
        applyLiveCandle(parseCandleRow(row));
      }
    },
  });

  /* ---------------- Binance futures WS: aggTrade + forceOrder ---------------- */

  const binanceWs = new WsClient({
    label: 'binance-fut',
    url: BINANCE_WS,
    pingMs: 0, // Binance skickar server-ping; vi svarar automatiskt i webbläsaren.
    onOpen() {},
    onStatus(ok, msg) {
      setPart('binanceFut', 'ws', ok, msg || 'frånkopplad', true);
    },
    onMessage(data) {
      if (!data) return;
      const d = data.data && data.stream ? data.data : data;
      if (!d || !d.e) return;
      if (d.s && d.s !== 'BTCUSDT') return;
      if (d.e === 'aggTrade') {
        setPart('binanceFut', 'ws', true);
        const p = num(d.p);
        const q = num(d.q);
        if (!Number.isFinite(p) || !Number.isFinite(q)) return;
        // m = "är köparen market maker?" -> true betyder att säljaren var taker.
        emitTrade('binanceFut', d.m ? 'sell' : 'buy', p, p * q, num(d.T));
      } else if (d.e === 'forceOrder') {
        setPart('binanceFut', 'ws', true);
        const o = d.o || {};
        const p = num(o.ap) || num(o.p);
        const q = num(o.q) || num(o.z);
        if (!Number.isFinite(p) || !Number.isFinite(q)) return;
        // SELL = long likviderad, BUY = short likviderad.
        const side = o.S === 'SELL' ? 'long' : 'short';
        emitLiq('binanceFut', side, p, p * q, num(o.T) || num(d.E));
      }
    },
  });

  /* ---------------- Bybit WS: orderbook + trades + liquidations ---------------- */

  let bybitDepth = 1000;
  let bybitLastU = 0;
  let bybitSubscribed = false;
  let bybitResyncMs = 0;

  function bybitTopics() {
    return [
      'orderbook.' + bybitDepth + '.BTCUSDT',
      'publicTrade.BTCUSDT',
      'allLiquidation.BTCUSDT',
    ];
  }

  function bybitSubscribe() {
    if (bybitSubscribed) return;
    const ok = bybitWs.send({ op: 'subscribe', args: bybitTopics() });
    if (ok) bybitSubscribed = true;
  }

  const bybitWs = new WsClient({
    label: 'bybit',
    url: BYBIT_WS,
    pingMs: 20000,
    pingPayload: () => ({ op: 'ping' }),
    onOpen() {
      bybitSubscribed = false;
      bybitLastU = 0;
      bybitSubscribe();
    },
    onStatus(ok, msg) {
      setPart('bybit', 'ws', ok, msg || 'frånkopplad', true);
    },
    onMessage(data) {
      if (!data) return;
      if (data.op === 'pong') return;
      if (data.op === 'subscribe') {
        setPart('bybit', 'ws', true);
        return;
      }
      if (data.op === 'error' || data.success === false) {
        const msg = String(data.ret_msg || data.retMsg || 'prenumerationsfel');
        // Fallback till grundare bok om 1000-nivåer inte erbjuds.
        if (bybitDepth === 1000) {
          bybitDepth = 200;
          bybitSubscribed = false;
          setPart('bybit', 'ws', false, msg + ' (byter till orderbook.200)', true);
          bybitWs.reconnect('byter djup');
        } else {
          setPart('bybit', 'ws', false, msg, true);
        }
        return;
      }
      const topic = data.topic || '';
      if (topic.indexOf('orderbook.') === 0) {
        const d = data.data || {};
        if (data.type === 'snapshot') {
          bybitLastU = Number(d.u) || 0;
          bybitApply(d, true);
          setPart('bybit', 'ws', true);
        } else if (data.type === 'delta') {
          const u = Number(d.u) || 0;
          if (bybitLastU && u && u !== bybitLastU + 1) {
            // Sekvensglapp -> lokal bok är opålitlig, hämta ny snapshot.
            if (nowMs() - bybitResyncMs > 10000) {
              bybitResyncMs = nowMs();
              bybitLastU = 0;
              bybitSubscribed = false;
              bybitWs.reconnect('sekvensglapp');
            }
            return;
          }
          bybitLastU = u || bybitLastU;
          bybitApply(d, false);
          setPart('bybit', 'ws', true);
        }
      } else if (topic.indexOf('publicTrade.') === 0) {
        setPart('bybit', 'ws', true);
        for (const t of data.data || []) {
          if (t.s && t.s !== 'BTCUSDT') continue;
          const p = num(t.p);
          const v = num(t.v);
          if (!Number.isFinite(p) || !Number.isFinite(v)) continue;
          emitTrade('bybit', t.S === 'Sell' ? 'sell' : 'buy', p, p * v, num(t.T));
        }
      } else if (topic.indexOf('allLiquidation.') === 0) {
        setPart('bybit', 'ws', true);
        for (const t of data.data || []) {
          if (t.s && t.s !== 'BTCUSDT') continue;
          const p = num(t.p);
          const v = num(t.v);
          if (!Number.isFinite(p) || !Number.isFinite(v)) continue;
          // Bybit: S är POSITIONSSIDA. 'Buy' => long likviderades.
          const side = t.S === 'Buy' ? 'long' : 'short';
          emitLiq('bybit', side, p, p * v, num(t.T));
        }
      }
    },
  });

  /* ---------------- poll-loopar ---------------- */

  function every(fn, ms) {
    let busy = false;
    const wrapped = async () => {
      if (busy || stopped) return;
      busy = true;
      try {
        await fn();
      } catch (e) {
        console.warn('[feeds] poll-loop', e);
      } finally {
        busy = false;
      }
    };
    // Första anropet direkt (men låt start() returnera först).
    Promise.resolve().then(wrapped);
    const id = setInterval(wrapped, ms);
    timers.push(id);
    return id;
  }

  /* ---------------- publikt API ---------------- */

  function start() {
    if (started) return;
    started = true;
    stopped = false;

    // Nollställ delströmmarnas status (kan vara satta av ett tidigare stopp).
    for (const key of STATUS_KEYS) {
      for (const name of Object.keys(parts[key])) {
        parts[key][name] = mkPart();
      }
      lastOkMs[key] = 0;
    }
    lastStatusSig = '';

    // Status direkt så UI har något att visa.
    const initial = statusSnapshot();
    lastStatusSig = statusSig(initial);
    lastStatusEmitMs = nowMs();
    emit('status', initial);
    if (onStatusCb) {
      try {
        onStatusCb(initial);
      } catch (_) {}
    }

    // OKX
    loadCandles();
    every(pollOkxBook, 2000);
    every(pollOi, 30000);
    every(loadOiHistory, 300000);

    // Övriga börser
    every(pollBinanceSpotBook, 3000);
    every(pollBinanceFutBook, 3000);
    every(pollKrakenBook, 5000);

    // WebSockets
    okxPublicWs.open();
    okxBusinessWs.open();
    binanceWs.open();
    bybitWs.open();
    wsClients.push(okxPublicWs, okxBusinessWs, binanceWs, bybitWs);

    // Bok-emit max 1/s.
    timers.push(
      setInterval(() => {
        try {
          emitBook(false);
        } catch (e) {
          console.warn('[feeds] book-emit', e);
        }
      }, 500)
    );

    // Självläkning: om candles står still (WS nere länge) -> ladda om historik.
    timers.push(
      setInterval(() => {
        if (!candles.length) return;
        const lastT = candles[candles.length - 1].time;
        const stale = nowMs() / 1000 - lastT > TF_SEC[timeframe] * 3;
        if (stale && nowMs() - candlesLoadedMs > 60000) loadCandles();
      }, 30000)
    );
  }

  function stop() {
    started = false;
    stopped = true;
    for (const id of timers) {
      clearInterval(id);
      clearTimeout(id);
    }
    timers.length = 0;
    for (const ws of wsClients) ws.close('stoppad');
    wsClients.length = 0;
    // Behåll lyssnarna så att start() igen fungerar utan omregistrering.
  }

  function setTimeframe(tf) {
    const next = normTf(tf);
    if (next === timeframe) return;
    timeframe = next;
    const nextChannel = 'candle' + okxTf(timeframe);
    const prevChannel = okxCandleChannel;
    okxCandleChannel = nextChannel;
    if (started && prevChannel !== nextChannel) {
      // Byt kanal på samma socket (behåll anslutningen).
      if (!okxBusinessWs.send({ op: 'unsubscribe', args: [{ channel: prevChannel, instId: INST_ID }] })) {
        // Socket nere – onOpen prenumererar på nya kanalen vid reconnect.
      }
      okxBusinessWs.send({ op: 'subscribe', args: [{ channel: nextChannel, instId: INST_ID }] });
    }
    // Ladda om candles + OI-historik (enligt kontrakt).
    candles = [];
    if (started) {
      loadCandles();
      loadOiHistory();
    }
  }

  function setBucket(n) {
    const v = Number(n);
    bucketSize = Number.isFinite(v) && v > 0 ? v : 10;
    bookDirty = true;
  }

  function setWhaleUsd(n) {
    const v = Number(n);
    whaleUsd = Number.isFinite(v) && v >= 0 ? v : 250000;
  }

  function getStatus() {
    return statusSnapshot();
  }

  return {
    start,
    stop,
    setTimeframe,
    setBucket,
    setWhaleUsd,
    on,
    off,
    getStatus,
    // Bekvämlighet för UI/tester (ej del av kontraktet men ofarligt):
    get symbol() {
      return symbol;
    },
    get timeframe() {
      return timeframe;
    },
    get candleList() {
      return candles;
    },
    get oiHistorySource() {
      return oiHistorySource;
    },
    get oiHistoryList() {
      return oiHistory;
    },
  };
}

export default createFeeds;
