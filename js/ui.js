// Svenska decimaltecken i fritext (t.ex. "$5.1M" -> "$5,1M", "0.48 %" -> "0,48 %").
function svNum(t) {
  return svTerms(String(t).replace(/(\d)\.(\d)/g, '$1,$2'));
}
// Engelska fackord i genererad text -> svenska (SPEC 3, regel 4).
function svTerms(s) {
  return s
    .replace(/(\d+)m-candle(s)?/g, '$1-minutersljus')
    .replace(/(\d+)h-candle(s)?/g, '$1-timmesljus')
    .replace(/\bcandles?\b/gi, 'ljus')
    .replace(/för lite för R:R/g, 'för lite vinst mot risk')
    .replace(/\bR:R\b/g, 'vinst mot risk')
    .replace(/\bPOC\b/g, 'mest handlade pris')
    .replace(/\blong där\b/g, 'köp där')
    .replace(/\bshort där\b/g, 'sälj där')
    .replace(/Whaleflöde/g, 'Valflöde')
    .replace(/\bRetail\b/g, 'Småhandlare')
    .replace(/\bretail\b/g, 'småhandlare')
    .replace(/\bwhale(s)?\b/gi, 'val');
}
// Urklippstext på svenska med klistringsbara priser (inga tusentalsavgränsare).
// Ex: "BTC KÖP limitorder 47997 · stopp 47829 · mål 1 48470 · mål 2 48900".
function copyOrderText(dir, how, entry, sl, tp1, tp2) {
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? String(Math.round(v)) : null);
  const parts = [`BTC ${dir === 'long' ? 'KÖP' : 'SÄLJ'} ${how} ${n(entry) ?? '–'}`];
  if (n(sl) != null) parts.push(`stopp ${n(sl)}`);
  if (n(tp1) != null) parts.push(`mål 1 ${n(tp1)}`);
  if (n(tp2) != null) parts.push(`mål 2 ${n(tp2)}`);
  return parts.join(' · ');
}
// js/ui.js – all DOM, Lightweight Charts och canvas-overlay.
// createUI(rootEl, opts) returnerar metoderna som main.js anropar.
// Innehåller ingen localStorage/sessionStorage/cookie.

const EX_LABEL = {
  okx: 'OKX',
  binanceFut: 'Binance Fut',
  binanceSpot: 'Binance Spot',
  bybit: 'Bybit',
  kraken: 'Kraken',
};

const EX_SHORT = { okx: 'OKX', binanceFut: 'BIN-F', binanceSpot: 'BIN-S', bybit: 'BYBIT', kraken: 'KRKN' };

const STATUS_ORDER = ['okx', 'binanceFut', 'binanceSpot', 'bybit', 'kraken'];

const COLORS = {
  bid: '#3fe08d',
  ask: '#ff3d68',
  amber: '#ffcc4d',
  amberSoft: 'rgba(255, 204, 77, 0.9)',
  poc: '#8f9bff',
  text: '#ecebf5',
  dim: '#8a8aa2',
  bandShort: '255, 196, 60',
  bandLong: '255, 74, 124',
};

const nf0 = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 0 });
const nf1 = new Intl.NumberFormat('sv-SE', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const nf2 = new Intl.NumberFormat('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function fmtPrice(p) {
  if (!Number.isFinite(p)) return '–';
  return nf0.format(p);
}
function fmtPrice1(p) {
  if (!Number.isFinite(p)) return '–';
  return nf1.format(p);
}
function fmtUsd(usd) {
  if (!Number.isFinite(usd)) return '–';
  const abs = Math.abs(usd);
  if (abs >= 1e9) return '$' + nf2.format(usd / 1e9) + ' mdr';
  if (abs >= 1e6) return '$' + nf1.format(usd / 1e6) + 'M';
  if (abs >= 1e3) return '$' + nf0.format(usd / 1e3) + 'k';
  return '$' + nf0.format(usd);
}
function fmtUsdShort(usd) {
  if (!Number.isFinite(usd)) return '–';
  if (Math.abs(usd) >= 1e9) return '$' + nf2.format(usd / 1e9) + 'mdr';
  if (Math.abs(usd) >= 1e6) return '$' + nf1.format(usd / 1e6) + 'M';
  if (Math.abs(usd) >= 1e3) return '$' + nf0.format(usd / 1e3) + 'k';
  return '$' + nf0.format(usd);
}
function fmtPct(v, dec = 2, signed = true) {
  if (!Number.isFinite(v)) return '–';
  const s = (signed && v > 0 ? '+' : '') + v.toFixed(dec).replace('.', ',');
  return s + ' %';
}
function fmtTime(ts) {
  const d = new Date(ts);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
}
function fmtClock(ts) {
  const d = new Date(ts);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
function fmtAge(sec) {
  if (!Number.isFinite(sec)) return '';
  if (sec < 60) return Math.round(sec) + 's';
  if (sec < 3600) return Math.floor(sec / 60) + 'm';
  return Math.floor(sec / 3600) + 'h';
}
function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, h / 2, w / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

export function createUI(rootEl, opts = {}) {
  const $ = (id) => rootEl.querySelector('#' + id);
  const el = {
    price: $('price'),
    change: $('change'),
    metaHigh: $('metaHigh'),
    metaLow: $('metaLow'),
    metaOi: $('metaOi'),
    metaSpread: $('metaSpread'),
    metaUpdated: $('metaUpdated'),
    heroTf: $('heroTf'),
    connDot: $('connDot'),
    connText: $('connText'),
    clock: $('clock'),
    chartWrap: $('chartWrap'),
    chart: $('chart'),
    overlay: $('chartOverlay'),
    loading: $('chartLoading'),
    empty: $('chartEmpty'),
    footLeft: $('chartFootLeft'),
    footRight: $('chartFootRight'),
    wallCountFoot: $('wallCountFoot'),
    zoneCountFoot: $('zoneCountFoot'),
    wfUpPrice: $('wfUpPrice'),
    wfUpPct: $('wfUpPct'),
    wfUpNote: $('wfUpNote'),
    wfUpBar: $('wfUpBar'),
    wfUpScore: $('wfUpScore'),
    wfDownPrice: $('wfDownPrice'),
    wfDownPct: $('wfDownPct'),
    wfDownNote: $('wfDownNote'),
    wfDownBar: $('wfDownBar'),
    wfDownScore: $('wfDownScore'),
    wfVerdict: $('wfVerdict'),
    setups: $('setupsList'),
    targetSetups: $('targetSetupsList'),
    studsSetups: $('studsSetupsList'),
    targetSetupCount: $('targetSetupCount'),
    studsSetupCount: $('studsSetupCount'),
    walls: $('wallsList'),
    wallsCount: $('wallsCount'),
    trades: $('tradesList'),
    tradeCount: $('tradeCount'),
    liqs: $('liqsList'),
    liqCount: $('liqCount'),
    oiValue: $('oiValue'),
    oiBtc: $('oiBtc'),
    oi1h: $('oi1h'),
    oi24h: $('oi24h'),
    spark: $('spark'),
    trend: $('trendBadge'),
    atr: $('atrVal'),
    marketNote: $('marketNote'),
    statusList: $('statusList'),
    statusSummary: $('statusSummary'),
    alarmBtn: $('alarmBtn'),
    alarmText: $('alarmText'),
    alarmPct: $('alarmPct'),
    tfSeg: $('tfSeg'),
    bucketSeg: $('bucketSeg'),
    minWallSeg: $('minWallSeg'),
    toast: $('toast'),
    mockFlag: $('mockFlag'),
    briefBody: $('briefBody'),
    viewToggle: $('viewToggle'),
    viewToggleText: $('viewToggleText'),
  };

  // ---------------------------------------------------------------- state
  let candles = [];
  let walls = [];
  let liq = null;
  let clusters = [];
  let profile = null;
  let oiLast = null;
  let oiHistory = [];
  let market = null;
  let price = null;
  // Prognoskonens längd i antal ljus (matchar forecast.horizonBars = 12).
  const CONE_BARS = 12;
  // Antal ladder-rader i enkel vy (avancerat visar alla).
  const LADDER_SIMPLE_ROWS = 7;
  let sizingLog = [];
  let changePct = null;
  let tradeN = 0;
  let liqN = 0;
  let lastDraw = 0;
  let drawQueued = false;
  let chartFromTime = 0;
  let alarmOn = false;

  // ---------------------------------------------------------------- chart
  let chart = null;
  let candleSeries = null;
  let volSeries = null;
  let ema20Series = null;
  let ema50Series = null;
  let ctx = null;
  let dpr = 1;

  const hasLib = typeof window !== 'undefined' && !!window.LightweightCharts;

  if (hasLib && el.chart) {
    const LC = window.LightweightCharts;
    chart = LC.createChart(el.chart, {
      autoSize: true,
      layout: {
        background: { type: 'solid', color: 'rgba(0,0,0,0)' },
        textColor: '#a6a6bd',
        fontFamily: "'JetBrains Mono', monospace",
        fontSize: 10,
      },
      grid: {
        vertLines: { color: 'rgba(255,255,255,0.035)', style: 0 },
        horzLines: { color: 'rgba(255,255,255,0.035)', style: 0 },
      },
      rightPriceScale: {
        borderColor: 'rgba(255,255,255,0.09)',
        scaleMargins: { top: 0.1, bottom: 0.12 },
        entireTextOnly: true,
      },
      leftPriceScale: { visible: false },
      timeScale: {
        borderColor: 'rgba(255,255,255,0.09)',
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 30,
        barSpacing: 6,
        minBarSpacing: 1.5,
        fixLeftEdge: false,
        lockVisibleTimeRangeOnResize: true,
      },
      crosshair: {
        mode: LC.CrosshairMode.Normal,
        vertLine: { color: 'rgba(195,255,61,0.28)', width: 1, style: 2, labelBackgroundColor: '#20202e' },
        horzLine: { color: 'rgba(195,255,61,0.28)', width: 1, style: 2, labelBackgroundColor: '#20202e' },
      },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true },
      localization: {
        locale: 'sv-SE',
        priceFormatter: (p) => fmtPrice(p),
        timeFormatter: (t) => {
          const d = new Date(t * 1000);
          return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
        },
      },
    });

    volSeries = chart.addHistogramSeries({
      priceScaleId: 'vol',
      priceFormat: { type: 'volume' },
      lastValueVisible: false,
      priceLineVisible: false,
    });
    chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.84, bottom: 0 }, visible: false });

    candleSeries = chart.addCandlestickSeries({
      upColor: '#2fe08a',
      downColor: '#ff3d68',
      borderUpColor: '#2fe08a',
      borderDownColor: '#ff3d68',
      wickUpColor: 'rgba(47,224,138,0.8)',
      wickDownColor: 'rgba(255,61,104,0.8)',
      priceLineColor: 'rgba(195,255,61,0.55)',
      priceLineWidth: 1,
      priceLineStyle: 2,
      lastValueVisible: true,
    });

    ema20Series = chart.addLineSeries({
      color: '#ffcc4d',
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });
    ema50Series = chart.addLineSeries({
      color: '#54d7ff',
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });

    chart.timeScale().subscribeVisibleLogicalRangeChange(() => scheduleDraw());

    ctx = el.overlay.getContext('2d');
    const ro = new ResizeObserver(() => {
      resizeCanvas();
      scheduleDraw();
    });
    ro.observe(el.chartWrap);
    resizeCanvas();
    // Rita om när webbtypsnitten är laddade så canvas-etiketterna blir korrekta.
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => scheduleDraw());
  } else {
    if (el.loading) el.loading.textContent = 'Kunde inte ladda Lightweight Charts (CDN blockerat?)';
  }

  function resizeCanvas() {
    if (!ctx) return;
    const rect = el.chartWrap.getBoundingClientRect();
    dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    el.overlay.width = Math.max(1, Math.round(rect.width * dpr));
    el.overlay.height = Math.max(1, Math.round(rect.height * dpr));
    el.overlay.style.width = rect.width + 'px';
    el.overlay.style.height = rect.height + 'px';
  }

  function scheduleDraw() {
    if (drawQueued) return;
    drawQueued = true;
    requestAnimationFrame(() => {
      drawQueued = false;
      drawOverlay();
    });
  }

  // ---------------------------------------------------------------- overlay
  function drawOverlay() {
    if (!ctx || !candleSeries) return;
    const rect = el.chartWrap.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    if (w < 20 || h < 20) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // Plotområdets högerkant (prisskalan ligger utanför).
    let plotRight = w - 62;
    try {
      const ps = chart.priceScale('right');
      const pw = typeof ps.width === 'function' ? ps.width() : 0;
      if (pw > 20 && pw < w * 0.4) plotRight = w - pw;
    } catch (e) { /* fallback */ }
    if (!Number.isFinite(plotRight) || plotRight <= 0) plotRight = w - 62;

    const yOf = (p) => {
      const y = candleSeries.priceToCoordinate(p);
      return y == null ? null : y;
    };
    const inside = (y) => y != null && y > -20 && y < h + 20;

    // ---- 0. Prognoskon (under zoner och väggar) ---------------------------
    // En lätt genomskinlig kon från sista stängningen 12 ljus åt höger:
    // halvbredden växer som sqrt(i/12) upp till forecast.expectedMovePct.
    const cone = coneGeom(plotRight, h);
    if (cone) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, plotRight, h);
      ctx.clip();

      const upGrad = ctx.createLinearGradient(0, cone.yUp, 0, cone.yClose);
      upGrad.addColorStop(0, 'rgba(47, 224, 138, 0.10)');
      upGrad.addColorStop(1, 'rgba(47, 224, 138, 0)');
      ctx.fillStyle = upGrad;
      ctx.beginPath();
      ctx.moveTo(cone.x0, cone.yClose);
      for (const p of cone.up) ctx.lineTo(p[0], p[1]);
      ctx.closePath();
      ctx.fill();

      const dnGrad = ctx.createLinearGradient(0, cone.yClose, 0, cone.yDown);
      dnGrad.addColorStop(0, 'rgba(255, 61, 104, 0)');
      dnGrad.addColorStop(1, 'rgba(255, 61, 104, 0.10)');
      ctx.fillStyle = dnGrad;
      ctx.beginPath();
      ctx.moveTo(cone.x0, cone.yClose);
      for (const p of cone.down) ctx.lineTo(p[0], p[1]);
      ctx.closePath();
      ctx.fill();

      ctx.setLineDash([3, 3]);
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(47, 224, 138, 0.34)';
      ctx.beginPath();
      cone.up.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255, 61, 104, 0.30)';
      ctx.beginPath();
      cone.down.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    // ---- 1. Likvidationsheatmap (band)
    // Dämpad skala: bara buckets >= 12 % av maxUsd ritas, styrka via sqrt.
    // Svaga band är nästan osynliga, starka lyser gult/orange som i referensen.
    if (liq && (liq.above?.length || liq.below?.length)) {
      const allZones = [...(liq.above || []), ...(liq.below || [])];
      const maxUsd = liq.maxUsd || Math.max(...allZones.map((z) => z.usd), 1);

      // Bucketens pris-spann (median av avstånden mellan zonnivåerna).
      const uniq = [...new Set(allZones.map((z) => Math.round(z.price * 100) / 100))].sort((a, b) => a - b);
      let bucketStep = 25;
      if (uniq.length > 2) {
        const diffs = uniq.slice(1).map((p, i) => p - uniq[i]).filter((d) => d > 0.5).sort((a, b) => a - b);
        if (diffs.length) bucketStep = diffs[Math.floor(diffs.length / 2)] || 25;
      }
      const yTop = yOf((price || 0) + bucketStep / 2);
      const yBot = yOf((price || 0) - bucketStep / 2);
      const bandH = Math.abs((yTop ?? 0) - (yBot ?? 0)) || 2;
      const bh = Math.max(1.5, bandH * 0.94);

      // Bara de tyngsta banden per sida ritas (annars blir proxy-modellen en
      // heltäckande matta). Golvet 12 % av maxUsd gäller fortfarande.
      const FLOOR = 0.12;
      const sqrtFloor = Math.sqrt(FLOOR);
      const TOP_PER_SIDE = 9;
      const picked = [];
      for (const side of ['above', 'below']) {
        const arr = (liq[side] || [])
          .filter((z) => z && Number.isFinite(z.price) && z.usd > 0 && z.usd / maxUsd >= FLOOR)
          .sort((a, b) => b.usd - a.usd)
          .slice(0, TOP_PER_SIDE);
        picked.push(...arr);
      }
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, plotRight, h);
      ctx.clip();
      for (const z of picked) {
        const rel = Math.max(0, Math.min(1, z.usd / maxUsd));
        if (rel < FLOOR) continue;
        const y = yOf(z.price);
        if (!inside(y)) continue;
        const t = (Math.sqrt(rel) - sqrtFloor) / (1 - sqrtFloor);
        const isShort = z.side === 'short';
        const rgb = isShort ? '255, 150, 40' : '255, 205, 60';
        const a = 0.03 + 0.42 * Math.pow(t, 1.5);
        ctx.shadowColor = `rgba(${rgb},${0.5 * t})`;
        ctx.shadowBlur = t > 0.6 ? 11 : 0;
        ctx.fillStyle = `rgba(${rgb},${a})`;
        ctx.fillRect(0, y - bh / 2, plotRight, bh);
        if (t > 0.62) {
          ctx.shadowBlur = 0;
          ctx.fillStyle = `rgba(255, 236, 170, ${0.22 + 0.38 * t})`;
          ctx.fillRect(0, y - Math.max(0.8, bh * 0.22) / 2, plotRight, Math.max(0.8, bh * 0.22));
        }
      }
      ctx.restore();
    }

    // ---- 2. Volymprofil mot högerkanten
    if (profile && profile.bins && profile.bins.length > 1) {
      const bins = profile.bins;
      const step = Math.abs(bins[1].price - bins[0].price) || 25;
      const maxVol = Math.max(...bins.map((b) => b.vol), 1);
      const maxW = Math.min(Math.max(plotRight * 0.16, 42), 92);
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, plotRight, h);
      ctx.clip();
      for (const b of bins) {
        const y = yOf(b.price);
        if (!inside(y)) continue;
        const y2 = yOf(b.price + step) ?? y - 2;
        const bh = Math.max(1.2, Math.abs(y2 - y) * 0.86);
        const bw = Math.max(1, (b.vol / maxVol) * maxW);
        const isPoc = Math.abs(b.price - profile.poc) < step / 2;
        ctx.fillStyle = isPoc ? 'rgba(255,204,77,0.34)' : 'rgba(140,150,255,0.13)';
        ctx.fillRect(plotRight - bw, y - bh / 2, bw, bh);
      }
      ctx.restore();
      const yPoc = yOf(profile.poc);
      if (inside(yPoc)) {
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(143,155,255,0.55)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, yPoc);
        ctx.lineTo(plotRight, yPoc);
        ctx.stroke();
        ctx.restore();
        drawPill(Math.max(6, plotRight - 96), yPoc - 11, 'Mest handlat ' + fmtPrice(profile.poc), {
          bg: 'rgba(18,18,30,0.92)', border: 'rgba(143,155,255,0.5)', color: '#aab3ff', font: '600 8.5px "JetBrains Mono", monospace',
        });
      }
    }

    // ---- 3. Väggar
    const narrow = plotRight < 520;
    const labelSlots = [];

    function placeLabel(desiredY, column, hgt) {
      const minY = 12;
      const maxY = h - 14;
      let y = Math.max(minY, Math.min(maxY, desiredY));
      const taken = column === 'shared'
        ? labelSlots
        : labelSlots.filter((p) => p.col === column || p.col === 'shared');
      let guard = 0;
      while (taken.some((p) => Math.abs(p.y - y) < hgt) && guard < 40 && y < maxY) {
        y += hgt;
        guard++;
      }
      if (y > maxY) {
        y = Math.max(minY, Math.min(maxY, desiredY));
        guard = 0;
        while (taken.some((p) => Math.abs(p.y - y) < hgt) && guard < 40 && y > minY) {
          y -= hgt;
          guard++;
        }
      }
      labelSlots.push({ y, col: column });
      return y;
    }

    const wallSort = [...walls]
      .filter((w) => w.status !== 'dragen')
      .sort((a, b) => Math.abs(a.distPct) - Math.abs(b.distPct))
      .slice(0, narrow ? 3 : 4);
    const dragged = walls.filter((w) => w.status === 'dragen');

    for (const w of [...wallSort, ...dragged]) {
      const y = yOf(w.price);
      if (!inside(y)) continue;
      const isBid = w.side === 'bid';
      const isDragged = w.status === 'dragen';
      const color = isBid ? COLORS.bid : COLORS.ask;
      ctx.save();
      ctx.globalAlpha = isDragged ? 0.5 : 1;
      ctx.strokeStyle = color;
      ctx.lineWidth = isDragged ? 1.4 : 2.4;
      if (isDragged) ctx.setLineDash([5, 4]);
      ctx.shadowColor = color;
      ctx.shadowBlur = isDragged ? 4 : 12;
      ctx.beginPath();
      ctx.moveTo(2, y);
      ctx.lineTo(plotRight, y);
      ctx.stroke();
      ctx.restore();
    }

    // Etiketter: väggar till höger, zoner till vänster. På smala skärmar delar de ytor.
    const wallLabels = [];
    for (const w of [...wallSort, ...dragged]) {
      const y = yOf(w.price);
      if (!inside(y)) continue;
      wallLabels.push({ y, w });
    }
    wallLabels.sort((a, b) => a.y - b.y);
    for (const { y, w } of wallLabels) {
      const isBid = w.side === 'bid';
      const isDragged = w.status === 'dragen';
      const ex = EX_SHORT[w.topEx] || String(w.topEx || '').toUpperCase();
      const text = narrow
        ? `${ex} ${isBid ? 'KÖP' : 'SÄLJ'}VÄGG ${fmtPrice(w.price)} · ${fmtUsdShort(w.usd)}`
        : `${ex} ${isBid ? 'KÖPVÄGG' : 'SÄLJVÄGG'} ${fmtPrice(w.price)} · ${fmtUsdShort(w.usd)} · ${fmtAge(w.ageSec)}${isDragged ? ' · DRAGEN' : ''}`;
      const py = placeLabel(y - 9, narrow ? 'shared' : 'right', 15);
      ctx.save();
      ctx.globalAlpha = isDragged ? 0.66 : 1;
      if (py !== y - 9) {
        ctx.strokeStyle = isBid ? 'rgba(63,224,141,0.3)' : 'rgba(255,61,104,0.3)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(plotRight - 3, y);
        ctx.lineTo(plotRight - 3, py + (py > y ? -7 : 7));
        ctx.stroke();
      }
      drawPill(plotRight - 6, py, text, {
        align: 'right',
        bg: 'rgba(10,10,16,0.92)',
        border: isBid ? 'rgba(63,224,141,0.55)' : 'rgba(255,61,104,0.55)',
        color: isBid ? '#7bf0b4' : '#ff8aa2',
        font: '600 8.5px "JetBrains Mono", monospace',
      });
      ctx.restore();
    }

    // ---- 4. Topp-likvidationszoner (gula etiketter)
    const clusterLabels = [];
    for (const z of clusters) {
      const y = yOf(z.price);
      if (y == null) continue;
      clusterLabels.push({ y, z });
    }
    clusterLabels.sort((a, b) => a.y - b.y);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, plotRight, h);
    ctx.clip();
    for (const { y, z } of clusterLabels) {
      const edge = y < 4 ? 'up' : y > h - 4 ? 'down' : null;
      const text = (edge === 'up' ? '↑ ' : edge === 'down' ? '↓ ' : '') + (narrow
        ? `LIKV.ZON ${fmtPrice(z.price)} · ${fmtUsdShort(z.usd)}`
        : `LIKVIDATIONSZON ${fmtPrice(z.price)} · ${fmtUsdShort(z.usd)}`);
      const py = placeLabel(edge === 'up' ? 10 : edge === 'down' ? h - 12 : y - 7, narrow ? 'shared' : 'left', 15);
      if (!edge) {
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = 'rgba(255,214,90,0.7)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(plotRight, y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.restore();
      }
      drawPill(8, py, text, {
        bg: 'rgba(26,21,7,0.95)',
        border: 'rgba(255,204,77,0.55)',
        color: '#ffd96b',
        font: '700 8.5px "JetBrains Mono", monospace',
      });
    }
    ctx.restore();

    // ---- 5. Kon-etiketter (Upp/Ner vid konens slut) ------------------------
    if (cone) {
      const scens = (briefData && Array.isArray(briefData.scenarios)) ? briefData.scenarios : [];
      const upS = scens.find((x) => x && x.key === 'up' && bNum(x.target) != null);
      const dnS = scens.find((x) => x && x.key === 'down' && bNum(x.target) != null);
      const lx = Math.min(cone.x1, plotRight - 6);
      if (upS) {
        const py = placeLabel(cone.yUp - 11, 'shared', 15);
        drawPill(lx, py, `Upp ${Math.round(bNum(upS.prob) ?? 0)} % · ${fmtPrice(bNum(upS.target))}`, {
          align: 'right',
          bg: 'rgba(10,10,16,0.74)',
          border: 'rgba(47,224,138,0.30)',
          color: '#7bf0b4',
          font: '600 8.5px "JetBrains Mono", monospace',
        });
      }
      if (dnS) {
        const py = placeLabel(cone.yDown + 11, 'shared', 15);
        drawPill(lx, py, `Ner ${Math.round(bNum(dnS.prob) ?? 0)} % · ${fmtPrice(bNum(dnS.target))}`, {
          align: 'right',
          bg: 'rgba(10,10,16,0.74)',
          border: 'rgba(255,61,104,0.30)',
          color: '#ff8aa2',
          font: '600 8.5px "JetBrains Mono", monospace',
        });
      }
    }
  }

  /**
   * Geometri för prognoskonen. Returnerar null när data saknas, värdet är 0
   * eller kon inte får plats i plotområdet. Allt i CSS-pixlar.
   */
  function coneGeom(plotRight, h) {
    const fc = briefData && briefData.forecast;
    const movePct = fc ? Number(fc.expectedMovePct) : NaN;
    if (!Number.isFinite(movePct) || movePct <= 0) return null;
    const last = candles[candles.length - 1];
    const close = last ? Number(last.close) : NaN;
    if (!Number.isFinite(close) || close <= 0) return null;

    let seriesLen = 0;
    try { seriesLen = candleSeries.data().length; } catch (e) { seriesLen = candles.length; }
    if (!seriesLen) return null;
    const n = seriesLen - 1;

    const ts = chart.timeScale();
    const x0 = ts.logicalToCoordinate(n);
    const x1 = ts.logicalToCoordinate(n + CONE_BARS);
    if (x0 == null || x1 == null || !Number.isFinite(x0) || !Number.isFinite(x1)) return null;
    if (x1 < 12 || x0 > plotRight - 4 || x1 - x0 < 10) return null;

    const yClose = candleSeries.priceToCoordinate(close);
    if (yClose == null) return null;

    const half = (i) => (movePct / 100) * close * Math.sqrt(i / CONE_BARS);
    const up = [];
    const down = [];
    for (let i = 0; i <= CONE_BARS; i++) {
      const x = x0 + (x1 - x0) * (i / CONE_BARS);
      const yU = candleSeries.priceToCoordinate(close + half(i));
      const yD = candleSeries.priceToCoordinate(close - half(i));
      if (yU != null) up.push([x, yU]);
      if (yD != null) down.push([x, yD]);
    }
    if (up.length < 2 || down.length < 2) return null;

    return {
      x0, x1, yClose,
      yUp: up[up.length - 1][1],
      yDown: down[down.length - 1][1],
      up, down,
      top: Math.min(...up.map((p) => p[1])),
      bottom: Math.max(...down.map((p) => p[1])),
    };
  }

  function drawPill(x, y, text, o) {
    ctx.font = o.font || '600 9px "JetBrains Mono", monospace';
    const tw = ctx.measureText(text).width;
    const padX = 5;
    const hh = 15;
    const ww = tw + padX * 2;
    const px = o.align === 'right' ? x - ww : x;
    ctx.fillStyle = o.bg;
    ctx.strokeStyle = o.border;
    ctx.lineWidth = 1;
    roundRect(ctx, px, y - hh / 2, ww, hh, 3);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = o.color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, px + padX, y + 0.5);
  }

  // ---------------------------------------------------------------- paneler
  function renderWalls() {
    const list = [...walls]
      .filter((w) => w.status !== 'dragen' || w.usd > 1_000_000)
      .sort((a, b) => Math.abs(a.distPct) - Math.abs(b.distPct))
      .slice(0, 9);

    el.wallsCount.textContent = String(walls.length);
    el.wallCountFoot && (el.wallCountFoot.textContent = String(walls.length));

    if (!list.length) {
      el.walls.innerHTML = '<p class="empty">Inga väggar över tröskeln just nu.</p>';
      return;
    }
    el.walls.innerHTML = list.map((w) => {
      const isBid = w.side === 'bid';
      const st = w.status || 'aktiv';
      return `
        <div class="wall-row ${isBid ? 'is-bid' : 'is-ask'} ${st === 'dragen' ? 'is-dragen' : ''}">
          <span class="wall-side">${isBid ? 'KÖP' : 'SÄLJ'}</span>
          <span class="wall-price">${fmtPrice(w.price)}</span>
          <span class="wall-usd">${fmtUsdShort(w.usd)}</span>
          <span class="wall-dist">${fmtPct(w.distPct, 2)}</span>
          <span class="wall-sub">
            <span class="w-ex">${EX_LABEL[w.topEx] || w.topEx || '–'}</span>
            <span class="w-status is-${st === 'växer' ? 'vaxer' : st}">${st.toUpperCase()}</span>
            <span class="w-age">${fmtAge(w.ageSec)}</span>
            <span class="w-age">· ${Math.round(w.mult * 10) / 10}× median</span>
          </span>
        </div>`;
    }).join('');
  }

  let setupsCache = [];
  let copyState = { sig: '', until: 0, ok: false };
  let copyTimer = null;

  function setupSig(s) {
    return [s.dir, s.entry, s.sl, s.tp1, s.tp2, s.rr].join('|');
  }

  function setupCard(s, i) {
    const isLong = s.dir === 'long';
    const done = copyState.sig === setupSig(s);
    return `
        <div class="setup ${isLong ? 'is-long' : 'is-short'}">
          <div class="setup-head">
            <span class="dir ${isLong ? 'dir-long' : 'dir-short'}">${isLong ? '▲ KÖP' : '▼ SÄLJ'}</span>
            <span class="setup-label">${escapeHtml(svNum(s.label || ''))}</span>
            <span class="rr" title="Vinst mot risk: hur mycket du kan tjäna per krona du riskerar">Vinst mot risk ${nf1.format(s.rr)}</span>
          </div>
          <div class="setup-prices">
            <div><span>Ingång</span><b>${fmtPrice1(s.entry)}</b></div>
            <div class="p-sl"><span>Stopp</span><b>${fmtPrice1(s.sl)}</b></div>
            <div class="p-tp"><span>Mål 1</span><b>${fmtPrice1(s.tp1)}</b></div>
            <div class="p-tp"><span>Mål 2</span><b>${fmtPrice1(s.tp2)}</b></div>
          </div>
          <div class="setup-foot">
            <span class="reason">${escapeHtml(svNum(s.reason || ''))}</span>
            <button type="button" class="copy${done && copyState.ok ? ' is-done' : ''}" data-setup="${i}">${done ? (copyState.ok ? 'Kopierat' : 'Kunde ej') : 'Kopiera'}</button>
          </div>
        </div>`;
  }

  function bindCopyButtons(container, list) {
    container.querySelectorAll('.copy').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = list[Number(btn.dataset.setup)];
        if (!s) return;
        const sig = setupSig(s);
        const txt = copyOrderText(s.dir, 'limitorder', s.entry, s.sl, s.tp1, s.tp2);
        copyText(txt).then((ok) => {
          copyState = { sig, until: Date.now() + 1600, ok };
          btn.classList.toggle('is-done', ok);
          btn.textContent = ok ? 'Kopierat' : 'Kunde ej';
          clearTimeout(copyTimer);
          copyTimer = setTimeout(() => {
            if (copyState.sig !== sig) return;
            copyState = { sig: '', until: 0, ok: false };
            renderSetupGroups(setupsCache);
          }, 1600);
        });
      });
    });
  }

  function renderSetupGroup(list, container, emptyText) {
    if (!container) return 0;
    const rows = list || [];
    if (!rows.length) {
      container.innerHTML = `<p class="empty">${escapeHtml(emptyText || 'Inget läge just nu')}</p>`;
      return 0;
    }
    container.innerHTML = rows.map((s, i) => setupCard(s, i)).join('');
    bindCopyButtons(container, rows);
    return rows.length;
  }

  function renderSetupGroups(groups) {
    const targets = (groups && groups.targets) || [];
    const studs = (groups && groups.studs) || [];
    setupsCache = { targets, studs };
    if (copyState.sig && Date.now() >= copyState.until) copyState = { sig: '', until: 0, ok: false };
    const nt = renderSetupGroup(targets, el.targetSetups, 'Inget läge just nu');
    const ns = renderSetupGroup(studs, el.studsSetups, 'Inget läge just nu');
    if (el.targetSetupCount) el.targetSetupCount.textContent = String(nt);
    if (el.studsSetupCount) el.studsSetupCount.textContent = String(ns);
  }

  // Bakåtkompatibel metod: en lista behandlas som studs-idéer.
  function renderSetups(list) {
    renderSetupGroups({ targets: [], studs: list || [] });
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) { /* faller igenom */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (e) {
      return false;
    }
  }

  function pushRow(container, html, max = 14) {
    const emptyP = container.querySelector('.empty');
    if (emptyP) emptyP.remove();
    container.insertAdjacentHTML('afterbegin', html);
    while (container.children.length > max) container.removeChild(container.lastElementChild);
  }

  function drawSpark() {
    const cv = el.spark;
    if (!cv || !oiHistory.length) return;
    const c = cv.getContext('2d');
    const W = cv.width;
    const H = cv.height;
    c.clearRect(0, 0, W, H);
    const data = oiHistory.slice(-64);
    const vals = data.map((p) => p.oiUsd);
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = max - min || 1;
    const pad = 4;
    const xOf = (i) => pad + (i / Math.max(1, data.length - 1)) * (W - pad * 2);
    const yOf = (v) => H - pad - ((v - min) / span) * (H - pad * 2);

    const grad = c.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, 'rgba(195,255,61,0.28)');
    grad.addColorStop(1, 'rgba(195,255,61,0)');
    c.beginPath();
    data.forEach((p, i) => {
      const x = xOf(i);
      const y = yOf(p.oiUsd);
      if (i === 0) c.moveTo(x, y); else c.lineTo(x, y);
    });
    const lastX = xOf(data.length - 1);
    c.lineTo(lastX, H);
    c.lineTo(xOf(0), H);
    c.closePath();
    c.fillStyle = grad;
    c.fill();

    c.beginPath();
    data.forEach((p, i) => {
      const x = xOf(i);
      const y = yOf(p.oiUsd);
      if (i === 0) c.moveTo(x, y); else c.lineTo(x, y);
    });
    c.strokeStyle = '#c3ff3d';
    c.lineWidth = 1.4;
    c.stroke();

    const ly = yOf(vals[vals.length - 1]);
    c.beginPath();
    c.arc(lastX, ly, 2.2, 0, Math.PI * 2);
    c.fillStyle = '#c3ff3d';
    c.fill();
  }

  function updateStatusSummary(map) {
    const keys = STATUS_ORDER.filter((k) => map[k]);
    const ok = keys.filter((k) => map[k].ok).length;
    el.statusSummary.textContent = `${ok}/${keys.length || 5}`;
    el.connText.textContent = ok >= 4 ? 'DIREKT' : ok >= 2 ? 'BEGRÄNSAD' : 'NERE';
    el.connDot.className = 'dot ' + (ok >= 4 ? 'dot-live' : ok >= 2 ? 'dot-warn' : 'dot-err');
  }

  // ---------------------------------------------------------------- kontroller
  function wireSeg(container, attr, cb) {
    if (!container) return;
    container.addEventListener('click', (e) => {
      const btn = e.target.closest('button[' + attr + ']');
      if (!btn) return;
      container.querySelectorAll('button').forEach((b) => {
        const on = b === btn;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      cb(btn.getAttribute(attr));
    });
  }

  wireSeg(el.tfSeg, 'data-tf', (v) => {
    if (opts.onTimeframe) opts.onTimeframe(v);
  });
  wireSeg(el.bucketSeg, 'data-bucket', (v) => {
    if (opts.onBucket) opts.onBucket(Number(v));
  });
  wireSeg(el.minWallSeg, 'data-minwall', (v) => {
    if (opts.onMinWall) opts.onMinWall(Number(v));
  });

  if (el.alarmBtn) {
    el.alarmBtn.addEventListener('click', async () => {
      alarmOn = !alarmOn;
      el.alarmBtn.classList.toggle('is-on', alarmOn);
      el.alarmBtn.setAttribute('aria-pressed', alarmOn ? 'true' : 'false');
      el.alarmText.textContent = alarmOn ? 'På' : 'Av';
      if (alarmOn && 'Notification' in window && Notification.permission === 'default') {
        try { await Notification.requestPermission(); } catch (e) { /* ignoreras */ }
      }
      if (opts.onAlarm) opts.onAlarm(alarmOn, Number(el.alarmPct.value));
      if (alarmOn) showToast('Larm på · pip + notis inom ' + String(el.alarmPct.value).replace('.', ',') + ' % från aktiv vägg/zon');
    });
  }
  if (el.alarmPct) {
    el.alarmPct.addEventListener('change', () => {
      if (opts.onAlarm) opts.onAlarm(alarmOn, Number(el.alarmPct.value));
    });
  }

  // Alla väntande timers rensas när en ny toast visas, annars kan en gammal
  // dölj-timer släcka nästa toast efter en bråkdels sekund.
  let toastTimer = null;
  let toastHideTimer = null;
  let toastRaf = 0;
  function showToast(msg, ms = 3800) {
    if (!el.toast) return;
    clearTimeout(toastTimer);
    clearTimeout(toastHideTimer);
    if (toastRaf) cancelAnimationFrame(toastRaf);
    el.toast.hidden = false;
    el.toast.textContent = msg;
    toastRaf = requestAnimationFrame(() => { toastRaf = 0; el.toast.classList.add('is-visible'); });
    toastTimer = setTimeout(() => {
      el.toast.classList.remove('is-visible');
      toastHideTimer = setTimeout(() => { el.toast.hidden = true; }, 260);
    }, ms);
  }

  // Klocka
  function tickClock() {
    if (el.clock) el.clock.textContent = fmtTime(Date.now());
  }
  tickClock();
  setInterval(tickClock, 1000);

  // ---------------------------------------------------------------- Beslut
  // setBrief(brief) ritar beslutspanelen (SPEC 2, del B). Allt är defensivt:
  // saknade fält ger streck i stället för krasch. Ingen storage, inget nätverk.
  const briefInitialHTML = el.briefBody ? el.briefBody.innerHTML : '';
  let briefData = null;
  let briefCopyTimer = null;
  let stampEl = null;
  // Statusrader för "Skicka till bot", per plan-index. Bara i minnet (ingen storage).
  // { text, at, limit } – gäller i 30 s och bara så länge orderns limitpris är detsamma.
  const SEND_NOTE_MS = 30000;
  const sendNotes = new Map();
  const sameLimit = (a, b) => a != null && b != null && Math.round(a * 10) === Math.round(b * 10);
  function sendNoteFor(idx, o) {
    const n = sendNotes.get(idx);
    if (!n) return '';
    if (Date.now() - n.at > SEND_NOTE_MS || !sameLimit(n.limit, bNum(o && o.limit))) {
      sendNotes.delete(idx);
      return '';
    }
    return n.text;
  }
  const logSeen = new WeakMap();
  let STAMP_FMT;
  try {
    STAMP_FMT = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  } catch (e) {
    STAMP_FMT = { format: (d) => fmtTime(d.getTime()) };
  }

  const bNum = (v) => {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
    return null;
  };
  const bClamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const bDirClass = (d) => (d === 'upp' ? 'is-up' : d === 'ner' ? 'is-down' : 'is-flat');
  const bPrice = (v) => (bNum(v) == null ? '–' : fmtPrice1(bNum(v)));
  // Klistringsvänligt: bara siffror, inga tusentalsavgränsare.
  const bPlainPrice = (p) => String(Math.round(p));
  // Avstånd i %: färre decimaler när talet är stort så kolumnen aldrig klipps.
  const bPct = (v) => {
    const n = bNum(v);
    if (n == null) return '–';
    const a = Math.abs(n);
    return fmtPct(n, a >= 100 ? 0 : a >= 10 ? 1 : 2);
  };

  function showBriefWaiting() {
    if (!el.briefBody) return;
    el.briefBody.innerHTML = briefInitialHTML || '<p class="bw-msg" role="status">Beräknar lutning …</p>';
  }

  // ---- Bevisetiketter (SPEC 3, regel 6). Saknas brief.evidence visas OKÄNT –
  // aldrig något starkare än det analytics faktiskt levererat.
  const EV_LABELS = ['VERIFIERAT', 'SANNOLIKT', 'EXPERIMENTELLT', 'OKÄNT'];
  const evOf = (key) => {
    const ev = briefData && briefData.evidence && briefData.evidence[key];
    const label = ev && EV_LABELS.includes(String(ev.label || '').toUpperCase()) ? String(ev.label).toUpperCase() : 'OKÄNT';
    const text = ev && ev.text ? svNum(ev.text) : 'Underlaget är inte märkt ännu – behandla det som okänt.';
    return { label, text };
  };
  const evCls = (label) => 'ev-' + label.toLowerCase().replace(/[åä]/g, 'a').replace(/ö/g, 'o');

  /** Rubrikrad för ett av de fem blocken: siffra, fråga, ev. meta, bevisetikett. */
  function qHead(n, title, evKey, meta, metaSimple) {
    const ev = evOf(evKey);
    return `
        <div class="brief-sec-head">
          <span class="q-num" aria-hidden="true">${n}</span>
          <span>${escapeHtml(title)}</span>
          ${meta ? `<span class="brief-sec-meta"${metaSimple ? '' : ' data-simple-hide'}>${typeof meta === 'object' && meta.html ? meta.html : escapeHtml(meta)}</span>` : ''}
          <span class="ev-tag ${evCls(ev.label)}" title="${escapeHtml(ev.text)}" aria-label="Bevis: ${ev.label}. ${escapeHtml(ev.text)}">${ev.label}</span>
        </div>`;
  }
  const evSrc = (evKey) => `<p class="ev-src" data-simple-hide>${escapeHtml(evOf(evKey).text)}</p>`;

  /** Priset som Briefen gäller: brief.price → live-priset → räknat ur en order. */
  function briefPx() {
    let px = bNum(briefData && briefData.price) ?? (Number.isFinite(price) ? price : null);
    if (px == null) {
      const orders = briefData && briefData.plan && Array.isArray(briefData.plan.orders) ? briefData.plan.orders : [];
      const ref = orders.find((o) => o && bNum(o.limit) != null && bNum(o.distPct) != null);
      if (ref) px = bNum(ref.limit) / (1 + bNum(ref.distPct) / 100);
    }
    return px;
  }

  // ---- Fråga 1: Var väntar ordrarna?
  const OWNER_WORD = { inst: 'institution', val: 'val' };

  /** Plockar fram en sida ur brief.waiting, eller härleder den ur stegen (närmaste vägg). */
  function waitSides() {
    const w = briefData && briefData.waiting;
    if (w && typeof w === 'object') {
      return { sell: w.sell || null, buy: w.buy || null, known: true, text: w.text ? svNum(w.text) : '' };
    }
    const rows = briefData && briefData.ladder && Array.isArray(briefData.ladder.rows) ? briefData.ladder.rows : null;
    if (!rows) return { sell: null, buy: null, known: false, text: '' };
    const nearest = (side) => rows
      .filter((r) => r && r.kind === 'Vägg' && r.side === side && bNum(r.price) != null)
      .sort((a, b) => Math.abs(bNum(a.distPct) ?? 99) - Math.abs(bNum(b.distPct) ?? 99))[0] || null;
    const pick = (r) => (r ? { price: bNum(r.price), usd: bNum(r.usd), distPct: bNum(r.distPct), ex: r.ex || null, owner: null } : null);
    return { sell: pick(nearest('up')), buy: pick(nearest('down')), known: true, text: '' };
  }

  // Storleksklass (analytics: tier {key,label,isBig} + isBig). Saknas båda → null.
  const TIER_KEY = { stor: 'stor', big: 'stor', large: 'stor', medel: 'medel', mid: 'medel', medium: 'medel', liten: 'liten', small: 'liten' };
  const TIER_WORD = { stor: 'STOR', medel: 'MEDEL', liten: 'LITEN' };
  function tierOf(o) {
    if (!o) return null;
    const t = o.tier && typeof o.tier === 'object' ? o.tier : null;
    let key = t && t.key ? TIER_KEY[String(t.key).toLowerCase()] : null;
    if (!key && t && t.label) key = TIER_KEY[String(t.label).toLowerCase()] || null;
    const big = o.isBig === true || (t && t.isBig === true) || key === 'stor';
    if (!key && big) key = 'stor';
    if (!key) return null;
    return { key, word: TIER_WORD[key], big };
  }
  const tierBadge = (tr) => (tr ? `<span class="wait-tier wait-tier-${tr.key}">${tr.word}</span>` : '');

  function briefWaitHtml() {
    const ws = waitSides();
    const px = briefPx();
    const w = briefData && briefData.waiting && typeof briefData.waiting === 'object' ? briefData.waiting : null;
    const samePx = (a, b) => a && b && bNum(a.price) != null && bNum(b.price) != null && Math.round(bNum(a.price) * 10) === Math.round(bNum(b.price) * 10);
    const bigSell = w && w.bigSell && bNum(w.bigSell.price) != null && !samePx(w.bigSell, ws.sell) ? w.bigSell : null;
    const bigBuy = w && w.bigBuy && bNum(w.bigBuy.price) != null && !samePx(w.bigBuy, ws.buy) ? w.bigBuy : null;
    const row = (side, o, bigRow) => {
      const isSell = side === 'sell';
      const cls = (isSell ? 'is-sell' : 'is-buy') + (bigRow ? ' is-big is-big-row' : '');
      const sideTxt = bigRow ? (isSell ? 'SÄLJARE 10M+ ▲' : 'KÖPARE 10M+ ▼') : (isSell ? 'SÄLJARE väntar ▲' : 'KÖPARE väntar ▼');
      const p = o ? bNum(o.price) : null;
      if (p == null) {
        const empty = ws.known
          ? `Ingen stor ${isSell ? 'säljorder' : 'köporder'} inom ${nf1.format(bNum(briefData && briefData.waiting && briefData.waiting.bandPct) ?? 1.5).replace(',0', '')} %`
          : 'Kan inte avgöras ännu';
        return `
          <div class="wait-row ${cls}">
            <span class="wait-side">${sideTxt}</span>
            <span class="wait-empty">${empty}</span>
          </div>`;
      }
      const d = bNum(o.distPct) ?? (px ? ((p - px) / px) * 100 : null);
      const distTxt = d == null ? '' : `${nf2.format(Math.abs(d))} % ${isSell ? 'över' : 'under'}`;
      const owner = OWNER_WORD[o.owner] || '';
      const usd = bNum(o.usd);
      const usdTxt = `${usd == null ? '–' : fmtUsdShort(usd)}${owner ? ' · ' + owner : ''}`;
      const exTxt = EX_LABEL[o.ex] || (o.ex ? String(o.ex) : '');
      const tr = bigRow ? (tierOf(o) || { key: 'stor', word: 'STOR', big: true }) : tierOf(o);
      const rowCls = cls + (!bigRow && tr && tr.big ? ' is-big' : '');
      const aria = `${isSell ? 'Säljare' : 'Köpare'} väntar på ${fmtPrice(p)}, ${usdTxt}${tr ? ', ' + tr.word.toLowerCase() + ' order' : ''}, ${distTxt}${exTxt ? ', ' + exTxt : ''}. Tryck för att kopiera priset.`;
      // 10M+-raderna är en översikt: inte klickbara, inte fokuserbara, ingen data-price.
      // Man kopierar från orderkorten i block 4.
      const attrs = bigRow
        ? `tabindex="-1" title="${exTxt ? escapeHtml(exTxt) : ''}" aria-label="${escapeHtml(aria.replace(' Tryck för att kopiera priset.', ''))}"`
        : `role="button" tabindex="0" title="Kopiera ${fmtPrice(p)}${exTxt ? ' · ' + escapeHtml(exTxt) : ''}" aria-label="${escapeHtml(aria)}"`;
      return `
          <div class="wait-row ${rowCls}" ${attrs}>
            <span class="wait-side">${sideTxt}</span>
            <span class="wait-px"${bigRow ? '' : ` data-price="${bPlainPrice(p)}"`}>${fmtPrice(p)}</span>
            <span class="wait-usd">${escapeHtml(usdTxt)}</span>
            ${tierBadge(tr)}
            <span class="wait-dist">${distTxt}</span>
          </div>`;
    };
    const nowRow = `
          <div class="wait-row is-now">
            <span class="wait-side">Pris nu</span>
            ${px == null ? '<span class="wait-empty">Kan inte avgöras ännu</span>' : `<span class="wait-px" data-price="${bPlainPrice(px)}">${fmtPrice(px)}</span>`}
          </div>`;
    return `
        <div class="wait-card">
          ${bigSell ? row('sell', bigSell, true) : ''}
          ${bigSell && !ws.sell ? '' : row('sell', ws.sell)}
          ${nowRow}
          ${bigBuy && !ws.buy ? '' : row('buy', ws.buy)}
          ${bigBuy ? row('buy', bigBuy, true) : ''}
        </div>
        ${ws.text ? `<p class="brief-hint" data-simple-hide>${escapeHtml(ws.text)}</p>` : ''}
        ${hasBigWait() ? '<p class="brief-hint" data-simple-hide>STOR = order på minst 10 miljoner dollar. Raderna märkta 10M+ är den närmaste stora ordern på varje sida.</p>' : ''}`;
  }

  function hasBigWait() {
    const w = briefData && briefData.waiting;
    return !!(w && ((w.bigSell && bNum(w.bigSell.price) != null) || (w.bigBuy && bNum(w.bigBuy.price) != null)));
  }

  // ---- Fråga 4, rad för brief.trade: en rad i enkel vy, hela kortet i Avancerat.
  function briefNowLineHtml(t) {
    // Enkel vy: bara ett läge som går att ta till marknadspris. En limit-trade
    // vore en tredje order bredvid de två korten – den visas bara i Avancerat.
    if (!t || t.entryType !== 'nu') return '';
    const isLong = t.dir === 'long';
    const px = briefPx() ?? bNum(t.entry);
    const parts = [`<b>${isLong ? '▲ KÖP' : '▼ SÄLJ'}</b> till marknadspris ca ${fmtPrice(px)}`];
    if (bNum(t.sl) != null) parts.push(`stopp ${fmtPrice(bNum(t.sl))}`);
    if (bNum(t.tp1) != null) parts.push(`mål ${fmtPrice(bNum(t.tp1))}`);
    return `
        <div class="now-line ${isLong ? 'is-long' : 'is-short'}">
          <span>Läge nu: ${parts.join(' · ')}</span>
          <button type="button" class="copy brief-copy" data-brief-copy>Kopiera</button>
        </div>`;
  }

  function briefTradeHtml(t) {
    if (!t) {
      const hasPlan = briefData && briefData.plan && briefData.plan.count > 0;
      const txt = briefData && briefData.noTrade
        ? (hasPlan ? 'Inget att ta direkt – lägg ordrarna i block 4 Så handlar du. ' + svNum(briefData.noTrade) : svNum(briefData.noTrade))
        : (hasPlan
          ? 'Inget att ta direkt – lägg limitordrarna i block 4 Så handlar du.'
          : 'Inget läge just nu – avvakta nästa ljus.');
      // Skriv inte bevakningsraden två gånger om texten redan ligger i noTrade.
      const watchRaw = briefData && briefData.watch && briefData.watch.text ? svNum(briefData.watch.text) : '';
      const watch = watchRaw && !txt.includes(watchRaw)
        ? `<p class="bt-none-watch">${escapeHtml(watchRaw)}</p>`
        : '';
      return `
        <div class="brief-trade is-none">
          <div class="bt-none-head">
            <span class="bt-none-dot" aria-hidden="true"></span>
            <b>Inget läge nu</b>
          </div>
          <p class="bt-none-text">${escapeHtml(txt)}</p>
          ${watch}
        </div>`;
    }

    const isLong = t.dir === 'long';
    const rr = bNum(t.rr);
    const kindTxt = t.kind === 'studs' ? 'Studs mot vägg' : 'Mot mål';
    const priceRow = (label, v, cls) => `
      <div${cls ? ` class="${cls}"` : ''}><span>${label}</span><b>${bPrice(v)}</b></div>`;
    const check = (Array.isArray(t.checklist) ? t.checklist : []).slice(0, 6).map((c) => {
      const ok = !!(c && c.ok);
      return `
        <li class="${ok ? 'ok' : 'bad'}">
          <span class="ck" aria-hidden="true">${ok ? '✓' : '✕'}</span>
          <span><span class="sr-only">${ok ? 'Uppfyllt: ' : 'Ej uppfyllt: '}</span>${escapeHtml(svNum((c && c.text) || ''))}</span>
        </li>`;
    }).join('');

    return `
      <div class="brief-trade ${isLong ? 'is-long' : 'is-short'}">
        <div class="setup-head bt-head">
          <span class="dir ${isLong ? 'dir-long' : 'dir-short'}">${isLong ? '▲ KÖP' : '▼ SÄLJ'}</span>
          <span class="setup-label bt-label" title="${escapeHtml(svNum(t.label || kindTxt))}">${escapeHtml(svNum(t.label || kindTxt))}</span>
          ${rr != null ? `<span class="rr" title="Vinst mot risk: hur många kronor du kan tjäna per krona du riskerar">Vinst mot risk ${nf1.format(rr)}</span>` : ''}
        </div>
        ${t.entryType === 'limit'
          ? `<p class="bt-entry-note">Lägg en limitorder på ${bPrice(t.entry)} – ${bPct(t.entryDistPct)} ${bNum(t.entryDistPct) < 0 ? 'under' : 'över'} priset. Ordern fylls bara om priset kommer dit.</p>`
          : '<p class="bt-entry-note is-now">Priset står vid ingången – går att ta nu.</p>'}
        <div class="setup-prices bt-prices">
          ${priceRow('Ingång', t.entry, '')}
          ${priceRow('Stopp', t.sl, 'p-sl')}
          ${priceRow('Mål 1', t.tp1, 'p-tp')}
          ${priceRow('Mål 2', t.tp2, 'p-tp')}
        </div>
        ${t.why ? `<p class="bt-why">${escapeHtml(svNum(t.why))}</p>` : ''}
        ${check ? `
        <div class="bt-check-wrap">
          <span class="bt-mini">Checklista</span>
          <ul class="bt-check">${check}</ul>
        </div>` : ''}
        ${t.invalidation ? `<p class="bt-inval"><span class="inv-ico" aria-hidden="true">!</span><span>${escapeHtml(svNum(t.invalidation))}</span></p>` : ''}
        <div class="bt-foot">
          <span class="bt-mini">${escapeHtml(kindTxt)}</span>
          <button type="button" class="copy brief-copy" data-brief-copy>Kopiera</button>
        </div>
      </div>`;
  }

  /**
   * Orderplan: limitordrar som ligger framför priset. Kort, ett kort per order,
   * med limitpris, stopp, mål 1, vinst mot risk och chans. Knappen kopierar hela ordern.
   */
  const SIZING_WORD = { dubbla: 'DUBBLA', behal: 'BEHÅLL', behall: 'BEHÅLL', halvera: 'HALVERA' };

  /** Raden som visar när positionsguiden senast bytte läge. */
  function posLogHtml() {
    const it = Array.isArray(sizingLog) ? sizingLog[0] : null;
    if (!it || !bNum(it.at)) return '';
    let hh;
    let mm;
    try { [hh, mm] = STAMP_FMT.format(new Date(bNum(it.at))).split(':'); } catch (e) { /* nedan */ }
    if (!hh || !mm) {
      const d = new Date(bNum(it.at));
      hh = String(d.getHours()).padStart(2, '0');
      mm = String(d.getMinutes()).padStart(2, '0');
    }
    const to = SIZING_WORD[it.to] || it.to;
    const from = SIZING_WORD[it.from] || it.from;
    const txt = `Senaste växling ${to} kl ${hh}:${mm} (var ${from})`;
    return `<p class="pos-log" aria-label="${escapeHtml(txt)}"><span class="pos-log-k">Senaste växling</span> <b>${escapeHtml(to)}</b> kl ${hh}:${mm} <span class="pos-log-prev">(var ${escapeHtml(from)})</span></p>`;
  }

  /**
   * Positionsguide: dubbla, behåll eller halvera baspositionen.
   * Bygger på fyra delar (stora aktörer, aggressivt flöde, lutning, scenarier).
   */
  function briefPosHtml(who) {
    const sz = who && who.sizing ? who.sizing : null;
    if (!sz) return `<p class="bp-empty">Kan inte avgöras ännu – för lite underlag.</p>${posLogHtml()}`;
    const act = sz.action === 'dubbla' ? 'dubbla' : sz.action === 'halvera' ? 'halvera' : 'behall';
    const word = act === 'dubbla' ? 'DUBBLA' : act === 'halvera' ? 'HALVERA' : 'BEHÅLL';
    const arrow = act === 'dubbla' ? '▲' : act === 'halvera' ? '▼' : '–';
    const factors = (Array.isArray(who.factors) ? who.factors : []).map((f) => {
      const d = f.dir === 'upp' ? 'up' : f.dir === 'ner' ? 'down' : 'flat';
      const ar = f.dir === 'upp' ? '▲' : f.dir === 'ner' ? '▼' : '–';
      const fv = bNum(f.value);
      const val = fv == null ? '' : `${fv > 0 ? '+' : fv < 0 ? '−' : ''}${nf0.format(Math.abs(fv))} poäng`;
      return `<li class="pf ${d}"><span class="pf-ar" aria-hidden="true">${ar}</span><span class="pf-label">${escapeHtml(svNum(f.label || ''))}</span>${val ? `<b class="pf-val">${val}</b>` : ''}</li>`;
    }).join('');
    return `
      <div class="pos-card is-${act}">
        <div class="pos-head">
          <span class="pos-kicker" data-simple-hide>Gör så här</span>
          <span class="pos-action" aria-label="${word}">${arrow} ${word}</span>
        </div>
        <p class="pos-text">${escapeHtml(svNum(sz.text || ''))}</p>
        ${factors ? `<ul class="pos-factors${(who.factors.length % 2) ? ' is-odd' : ''}" aria-label="Delar som väger in" data-simple-hide>${factors}</ul>` : ''}
        ${sz.note ? `<p class="pos-note">${escapeHtml(svNum(sz.note))}</p>` : ''}
        ${posLogHtml()}
      </div>`;
  }

  /** Vem köper: tre rader med köp- och säljandel per grupp. */
  const WHO_LABEL = { Retail: 'Småhandlare' };
  function briefWhoHtml(who) {
    if (!who || !Array.isArray(who.rows)) return '<p class="bp-empty">Kan inte avgöras ännu.</p>';
    const v = who.verdict || {};
    const vd = v.dir === 'upp' ? 'is-up' : v.dir === 'ner' ? 'is-down' : 'is-flat';
    const rows = who.rows.map((r) => {
      const buy = bNum(r.buy) ?? 0;
      const sell = bNum(r.sell) ?? 0;
      const tot = buy + sell;
      const buyPct = tot > 0 ? Math.round((buy / tot) * 100) : 50;
      const side = tot === 0 ? 'is-empty' : buyPct > 55 ? 'is-up' : buyPct < 45 ? 'is-down' : 'is-flat';
      const word = tot === 0 ? 'inga ordrar' : buyPct > 55 ? `▲ ${buyPct} % köp` : buyPct < 45 ? `▼ ${100 - buyPct} % sälj` : '– delat';
      const usdTxt = tot > 0 ? `${fmtUsdShort(buy)} köp / ${fmtUsdShort(sell)} sälj` : '';
      const label = WHO_LABEL[r.label] || r.label || '';
      return `
        <div class="who-row ${side}" title="${escapeHtml(usdTxt)}">
          <span class="who-label">${escapeHtml(label)}</span>
          <span class="who-bar" role="img" aria-label="${escapeHtml(label)}: ${word.replace(/[▲▼–] /, '')}">
            <i class="wb-buy" style="width:${tot > 0 ? Math.max(2, buyPct) : 0}%"></i>
            <i class="wb-sell" style="width:${tot > 0 ? Math.max(2, 100 - buyPct) : 0}%"></i>
          </span>
          <span class="who-pct">${word}</span>
        </div>`;
    }).join('');
    const vArrow = v.dir === 'upp' ? '▲ ' : v.dir === 'ner' ? '▼ ' : '';
    return `
      <div class="who-card">
        ${v.text ? `<p class="who-verdict ${vd}">${vArrow}${escapeHtml(svNum(v.text))}</p>` : ''}
        <div class="who-rows">${rows}</div>
        ${who.note ? `<p class="who-note" data-simple-hide>${escapeHtml(svNum(who.note))}</p>` : ''}
      </div>`;
  }

  /**
   * Orderplan i klartext: två kort, ett för köp (priset faller) och ett för sälj
   * (priset stiger). Alltid båda, även i enkel vy – annars ser planen ut att bara
   * peka åt ett håll. Siffrorna är klistringsbara, orden är vardagssvenska.
   */
  function briefPlanHtml(plan) {
    const orders = plan && Array.isArray(plan.orders) ? plan.orders.filter(Boolean) : [];
    const note = plan && plan.note ? svNum(plan.note) : '';
    const px = briefPx();
    const allOrders = plan && Array.isArray(plan.orders) ? plan.orders : [];

    // Närmaste order under priset (köp) och över priset (sälj).
    const byDist = (list) => list.slice().sort((a, b) => (bNum(a.absDist) ?? Math.abs(bNum(a.distPct) ?? 9)) - (bNum(b.absDist) ?? Math.abs(bNum(b.distPct) ?? 9)));
    const idxOf = (o) => allOrders.indexOf(o);
    const longO = byDist(orders.filter((o) => o.dir === 'long'))[0] || null;
    const shortO = byDist(orders.filter((o) => o.dir === 'short'))[0] || null;

    const signedPct = (from, to) => {
      const a = bNum(from);
      const b = bNum(to);
      if (a == null || b == null || !a) return '–';
      const v = ((b - a) / a) * 100;
      return `${v >= 0 ? '+' : '−'}${nf2.format(Math.abs(v))} %`;
    };

    // Storleksrad: hur stor ordern/väggen är som limiten ligger vid.
    const sizeLine = (o) => {
      const usd = bNum(o.wallUsd);
      if (usd == null || usd <= 0) return '';
      const tr = tierOf(o);
      const big = tr ? tr.big : o.isBig === true;
      const key = big ? 'stor' : tr ? tr.key : 'liten';
      const txt = key === 'stor'
        ? `Stor vägg ${fmtUsdShort(usd)} (10M+)`
        : key === 'medel' ? `Medelorder ${fmtUsdShort(usd)}` : `Liten order ${fmtUsdShort(usd)}`;
      return `<p class="bp-big-size${big ? ' is-big' : ''}">${txt}${o.snappedToBig === true ? (big ? ' · flyttad hit' : ' · flyttad till stor vägg') : ''}</p>`;
    };

    const bigCard = (o, side) => {
      const isLong = side === 'long';
      const limit = bNum(o.limit);
      const dist = bNum(o.distPct);
      const distTxt = dist == null ? '' : `${nf2.format(Math.abs(dist))} % ${isLong ? 'under' : 'över'} priset`;
      const usdDiff = px != null && limit != null ? Math.round(Math.abs(limit - px)) : null;
      // Chansen = att priset NÅR limiten (o.reach, historisk träfffrekvens).
      // Scenario-sannolikheten mäter något annat och används inte som ersättning.
      const reach = o.reach && typeof o.reach === 'object' ? o.reach : null;
      const rp = reach ? bNum(reach.pct) : null;
      const pct = rp == null ? null : bClamp(Math.round(rp), 0, 100);
      let basis = '';
      if (reach) {
        if (reach.text) basis = svNum(reach.text);
        else if (bNum(reach.hits) != null && bNum(reach.samples) != null) basis = `${nf0.format(bNum(reach.hits))} av ${nf0.format(bNum(reach.samples))} gånger`;
      }
      // Ordning: chansraden, storleksraden (om wallUsd finns), underlaget.
      const showBasis = basis && !(pct == null && /^kan inte avgöras/i.test(basis));
      const probHtml = (pct == null
        ? '<p class="bp-big-prob">Chans: kan inte avgöras</p>'
        : `<p class="bp-big-prob"><span class="bp-big-bar"><i style="width:${Math.max(2, pct)}%"></i></span>${pct} % chans att priset når dit</p>`)
        + sizeLine(o)
        + (showBasis ? `<p class="bp-big-basis">${escapeHtml(basis)}</p>` : '');
      const why = o.why ? svNum(o.why) : '';
      const valid = o.validText ? svNum(o.validText) : '';
      // Färgen visar utfall, inte prisriktning: vinst = grön, stopp = röd,
      // även på en sälj där vinsten ligger under limitpriset. Orden bär betydelsen.
      const rows = [
        [`${isLong ? 'Sälj' : 'Köp tillbaka'} med vinst`, o.tp1, signedPct(o.limit, o.tp1), 'is-up'],
        ['Stopp om det går fel', o.sl, signedPct(o.limit, o.sl), 'is-down'],
      ]
        .map(
          ([k, v, p, cls]) => `
          <li><span>${k}</span><b>${bPrice(v)}</b><em class="${cls}">${p} ${cls === 'is-up' ? 'vinst' : 'förlust'}</em></li>`,
        )
        .join('');
      return `
        <div class="bp-big ${isLong ? 'is-long' : 'is-short'}">
          <p class="bp-big-k">${isLong ? '▼ KÖP om priset faller' : '▲ SÄLJ om priset stiger'}</p>
          <p class="bp-big-px">${bPrice(o.limit)}</p>
          <p class="bp-big-sub">${distTxt}${usdDiff != null ? ` · ca ${nf0.format(usdDiff)} $ ${isLong ? 'lägre' : 'högre'}` : ''}</p>
          <ul class="bp-big-rows">${rows}</ul>
          ${probHtml}
          ${why ? `<p class="bp-big-why">${escapeHtml(why)}</p>` : ''}
          ${valid ? `<p class="bp-big-valid">${escapeHtml(valid)}</p>` : ''}
          <div class="bp-copy-row">
            <button type="button" class="copy bp-copy bp-big-copy" data-plan-copy="${idxOf(o)}" aria-label="Kopiera ${isLong ? 'köporder' : 'säljorder'} ${bPrice(o.limit)}">Kopiera order</button>
            <button type="button" class="copy bp-copy bp-send" data-plan-send="${idxOf(o)}" aria-label="Skicka ${isLong ? 'köporder' : 'säljorder'} ${bPrice(o.limit)} som underlag till boten">Skicka till bot</button>
          </div>
          <span class="bp-send-note" data-plan-note="${idxOf(o)}" aria-live="polite">${escapeHtml(sendNoteFor(idxOf(o), o))}</span>
        </div>`;
    };

    const missing = (side) => `
        <div class="bp-big is-empty ${side === 'long' ? 'is-long' : 'is-short'}">
          <p class="bp-big-k">${side === 'long' ? '▼ KÖP om priset faller' : '▲ SÄLJ om priset stiger'}</p>
          <p class="bp-big-empty">Ingen ${side === 'long' ? 'köporder' : 'säljorder'} just nu – ingen nivå nära nog.</p>
        </div>`;

    const intro =
      px == null
        ? ''
        : `<p class="bp-intro" data-simple-hide>Priset står på <b>${bPrice(px)}</b>. Du kan göra två saker: köpa om det faller, sälja om det stiger. Lägg båda ordrarna nu – de väntar själva.</p>`;

    // Avancerat: alla ordrar som förut, som en lista under de två korten.
    const full = allOrders
      .map((o, i) => {
        if (!o) return '';
        const isLong = o.dir === 'long';
        const dist = bNum(o.distPct);
        const q = o.quality === 'A' ? 'A' : o.quality === 'B' ? 'B' : 'C';
        const near = o.status === 'nära';
        const distTxt = dist == null ? '' : `${dist > 0 ? '+' : ''}${nf2.format(dist)} %`;
        const rp = o.reach && typeof o.reach === 'object' ? bNum(o.reach.pct) : null;
        const probTxt = rp == null ? 'okänd' : `${Math.round(rp)} %`;
        return `
        <div class="bp-card ${isLong ? 'is-long' : 'is-short'}${near ? ' is-near' : ''}" data-plan-index="${i}">
          <div class="bp-top">
            <span class="bp-side">${isLong ? '▼ KÖP' : '▲ SÄLJ'}</span>
            <span class="bp-limit" title="Limitpris">${bPrice(o.limit)}</span>
            <span class="bp-dist">${distTxt}</span>
            ${o.withBias === true ? '<span class="bp-tag" title="Ordern går med lutningen">med</span>' : o.withBias === false ? '<span class="bp-tag bp-tag-against" title="Ordern går mot lutningen – bara om priset når nivån">mot</span>' : ''}
            <span class="bp-q q-${q.toLowerCase()}" title="Kvalitet ${q} – vinst mot risk och chans">${q}</span>
          </div>
          <div class="bp-prices">
            <span><em>Stopp</em><b>${bPrice(o.sl)}</b></span>
            <span><em>Mål 1</em><b>${bPrice(o.tp1)}</b></span>
            <span><em title="Vinst mot risk">Vinst/risk</em><b>${bNum(o.rr) == null ? '–' : nf1.format(bNum(o.rr))}</b></span>
            <span><em title="Chans att priset når limitpriset">Når dit</em><b>${probTxt}</b></span>
          </div>
          <p class="bp-why">${escapeHtml(svNum(o.why || ''))}</p>
          <div class="bp-foot">
            <span class="bp-valid">${escapeHtml(svNum(o.validText || ''))}</span>
            <button type="button" class="copy bp-copy" data-plan-copy="${i}">Kopiera</button>
          </div>
        </div>`;
      })
      .join('');

    // "Mellan X och Y gör du inget": analytics plan.idle om den finns, annars egen uträkning.
    const idle = plan && plan.idle && typeof plan.idle === 'object' ? plan.idle : null;
    let gap = '';
    if (idle && idle.text) {
      gap = `<p class="bp-gap">${escapeHtml(svNum(idle.text))}</p>`;
    } else {
      const lows = orders.filter((o) => o.dir === 'long').map((o) => bNum(o.limit)).filter((v) => v != null);
      const highs = orders.filter((o) => o.dir === 'short').map((o) => bNum(o.limit)).filter((v) => v != null);
      const lo = idle && bNum(idle.low) != null ? bNum(idle.low) : (lows.length ? Math.max(...lows) : null);
      const hi = idle && bNum(idle.high) != null ? bNum(idle.high) : (highs.length ? Math.min(...highs) : null);
      if (lo != null && hi != null) gap = `<p class="bp-gap">Mellan <b>${bPrice(lo)}</b> och <b>${bPrice(hi)}</b> gör du inget.</p>`;
    }

    return `
      <div class="brief-plan${orders.length ? '' : ' is-empty'}">
        ${intro}
        <div class="bp-bigs">
          ${longO ? bigCard(longO, 'long') : missing('long')}
          ${shortO ? bigCard(shortO, 'short') : missing('short')}
        </div>
        ${orders.length ? '<p class="bp-send-help">Ordern läggs av boten eller dig. Appen skickar bara underlaget.</p>' : ''}
        ${gap}
        ${note ? `<p class="bp-note" data-simple-hide>${escapeHtml(note)}</p>` : ''}
        ${full ? `<div class="bp-list" data-simple-hide>${full}</div>` : ''}
      </div>`;
  }

  const LAD_KIND_TXT = { 'Vägg': 'Vägg', 'Likv.': 'Likv.', POC: 'Mest handlat' };
  function briefLadderHtml(lad) {
    if (!lad || !Array.isArray(lad.rows)) return '';
    let rows = lad.rows.filter((r) => r && bNum(r.price) != null);
    if (!rows.length) return '';
    rows.sort((a, b) => bNum(b.price) - bNum(a.price));

    const px = briefPx();

    // Enkel vy: bara de 7 närmaste nivåerna (plus «nu»-raden) så panelen blir kort.
    if (rootEl.classList.contains('is-simple') && rows.length > LADDER_SIMPLE_ROWS) {
      const ref = px != null ? px : bNum(rows[Math.floor(rows.length / 2)].price);
      rows = rows
        .slice()
        .sort((a, b) => Math.abs(bNum(a.price) - ref) - Math.abs(bNum(b.price) - ref))
        .slice(0, LADDER_SIMPLE_ROWS)
        .sort((a, b) => bNum(b.price) - bNum(a.price));
    }

    const rowHtml = (r) => {
      const p = bNum(r.price);
      const kind = r.kind === 'Likv.' ? 'Likv.' : r.kind === 'POC' ? 'POC' : 'Vägg';
      const kindTxt = LAD_KIND_TXT[kind];
      const kcls = kind === 'POC' ? 'k-poc' : kind === 'Likv.' ? 'k-liq' : 'k-wall';
      const sideCls = (r.side === 'down' ? 'is-down' : r.side === 'up' ? 'is-up' : '') + (kind === 'POC' ? ' is-poc' : '');
      const str = bClamp(bNum(r.strength) ?? 0, 0, 1);
      const distTxt = bPct(r.distPct);
      const usdTxt = fmtUsdShort(bNum(r.usd));
      const exTxt = EX_SHORT[r.ex] || String(r.ex || '').toUpperCase() || '–';
      return `
        <button type="button" class="lad-row ${sideCls}" data-price="${bPlainPrice(p)}" title="Kopiera ${fmtPrice(p)}" aria-label="Kopiera pris ${fmtPrice(p)}, ${kindTxt}, ${distTxt}, ${usdTxt}">
          <span class="lad-price">${fmtPrice(p)}</span>
          <span class="lad-dist">${distTxt}</span>
          <span class="lad-usd">${usdTxt}</span>
          <span class="lad-kind ${kcls}"${kind === 'POC' ? ' title="Mest handlade pris"' : ''}>${kindTxt}</span>
          <span class="lad-ex">${escapeHtml(exTxt)}</span>
          <span class="lad-str"><i style="width:${Math.max(4, Math.round(str * 100))}%"></i></span>
        </button>`;
    };

    const nowRow = px == null ? '' : `
      <div class="lad-row is-now" aria-current="true">
        <span class="lad-price">${fmtPrice(px)}</span>
        <span class="lad-dist">nu</span>
        <span class="lad-usd">–</span>
        <span class="lad-kind k-now">Pris</span>
        <span class="lad-ex">–</span>
        <span class="lad-str"><i style="width:100%"></i></span>
      </div>`;

    let body = '';
    let inserted = false;
    for (const r of rows) {
      if (!inserted && px != null && bNum(r.price) <= px) {
        body += nowRow;
        inserted = true;
      }
      body += rowHtml(r);
    }
    if (!inserted) body += nowRow;

    return `
      <div class="brief-ladder">
        <div class="lad-head" aria-hidden="true">
          <span>Pris</span><span>Avst.</span><span>Storlek</span><span>Typ</span><span>Börs</span><span></span>
        </div>
        ${body}
      </div>`;
  }

  // ---- Fråga 3: Vilket håll lutar det?
  const CERT_WORDS = ['svag', 'måttlig', 'stark'];
  function briefBiasHtml(b) {
    const dir = b.dir === 'upp' || b.dir === 'ner' ? b.dir : 'neutral';
    const conv = bClamp(Math.round(bNum(b.conviction) ?? 0), 0, 100);
    const dirTxt = dir === 'upp' ? '▲ UPP' : dir === 'ner' ? '▼ NER' : '– INGEN';
    const cert = CERT_WORDS.includes(b.certainty) ? b.certainty : null;
    const short = b.short
      ? svNum(b.short)
      : (dir === 'neutral' ? 'Ingen tydlig lutning' : `Lutar ${dir}`);
    return `
        <div class="brief-bias ${bDirClass(dir)}">
          <div class="brief-dir-row">
            <span class="brief-kicker" data-simple-hide>Lutning${briefData && briefData.mode && briefData.mode.label ? ' · ' + escapeHtml(svNum(briefData.mode.label)) : ''}</span>
            <span class="brief-dir">${dirTxt}</span>
            <span class="brief-pct" data-simple-hide title="Chans enligt scenarierna att priset går ${dir === 'neutral' ? 'åt något håll' : dir} · bevis: ${evOf('bias').label}">Modellen väger ${conv} % ${dir === 'neutral' ? 'sidledes' : dir}</span>
            ${cert ? `<span class="bias-cert" title="Hur säker lutningen är">Säkerhet: ${cert}</span>` : ''}
          </div>
          <div class="brief-conv" data-simple-hide role="img" aria-label="Övertygelse ${conv} procent${cert ? ', ' + cert : ''}"><span style="width:${Math.max(2, conv)}%"></span></div>
          <p class="bias-short">${escapeHtml(short)}</p>
          ${b.sentence ? `<p class="brief-sentence" data-simple-hide>${escapeHtml(svNum(b.sentence))}</p>` : ''}
        </div>`;
  }

  function renderBrief(brief) {
    if (!el.briefBody) return;
    if (!brief || !brief.bias) {
      briefData = null;
      showBriefWaiting();
      return;
    }
    briefData = brief;
    const simple = rootEl.classList.contains('is-simple');

    const b = brief.bias;

    const horizon = brief.horizon || {};
    const hzMin = bNum(horizon.minutes);
    let hzText = horizon.text ? String(horizon.text) : (hzMin != null ? `~${hzMin} min` : '');
    // Valt läge (Intradag/Swing) från analytics; saknas det gäller horisonten ovan.
    const mode = brief.mode && typeof brief.mode === 'object' ? brief.mode : null;
    const modeMin = mode ? bNum(mode.horizonMin) : null;
    if (mode && (mode.label || modeMin != null)) {
      const hz = modeMin == null ? '' : modeMin < 90 ? `~${Math.round(modeMin)} min` : modeMin < 2880 ? `~${nf0.format(Math.round(modeMin / 60))} h` : `~${nf0.format(Math.round(modeMin / 1440))} dygn`;
      hzText = [mode.label ? svNum(mode.label) : '', hz].filter(Boolean).join(' · ');
    }

    // Scenarier i fast ordning: upp, ner, sidledes – oavsett inmatad ordning.
    const src = Array.isArray(brief.scenarios) ? brief.scenarios : [];
    const scen = [['up', 'Upp'], ['down', 'Ner'], ['chop', 'Sidledes']].map(([key, fallback], i) => {
      const hit = src.find((s) => s && s.key === key) || src[i] || {};
      return {
        key,
        label: hit.label || fallback,
        prob: bNum(hit.prob),
        target: bNum(hit.target),
        distPct: bNum(hit.distPct),
      };
    });

    const scenHtml = scen.map((s) => {
      const cls = s.key === 'up' ? 'is-up' : s.key === 'down' ? 'is-down' : 'is-flat';
      const ar = s.key === 'up' ? '▲ ' : s.key === 'down' ? '▼ ' : '– ';
      const prob = s.prob == null ? null : bClamp(Math.round(s.prob), 0, 100);
      const dist = s.key !== 'chop' && s.distPct ? fmtPct(s.distPct, 2) : '';
      return `
        <div class="scen ${cls}">
          <div class="scen-top">
            <span class="scen-label">${ar}${escapeHtml(s.label)}</span>
            <span class="scen-prob">${prob == null ? '–' : prob + ' %'}</span>
          </div>
          <div class="scen-bar"><i style="width:${prob == null ? 0 : Math.max(2, prob)}%"></i></div>
          <div class="scen-target">${s.target == null ? '–' : fmtPrice(s.target)}</div>
          <div class="scen-dist">${dist || '&nbsp;'}</div>
        </div>`;
    }).join('');

    let primary = null;
    for (const s of scen) if (s.prob != null && (!primary || s.prob > primary.prob)) primary = s;

    let headline = brief.forecast && brief.forecast.headline ? String(brief.forecast.headline) : '';
    if (!headline && primary && primary.prob != null) {
      const p = Math.round(primary.prob);
      const hz = hzText ? ' ' + hzText : '';
      headline = primary.key === 'chop'
        ? `Sidledes – ${p} % chans${hz}`
        : `${primary.label}${primary.target != null ? ' till ' + fmtPrice(primary.target) : ''} – ${p} % chans${hz}`;
    }

    const confRaw = bNum(brief.confidence);
    const confN = confRaw == null ? null : bClamp(Math.round(confRaw), 0, 5);
    const dots = [1, 2, 3, 4, 5]
      .map((i) => `<i class="${confN != null && i <= confN ? 'on' : ''}"></i>`)
      .join('');
    const btNote = brief.backtest && brief.backtest.note ? svNum(brief.backtest.note) : '';

    const chips = (Array.isArray(brief.chips) ? brief.chips : []).slice(0, 5).map((c) => {
      if (!c) return '';
      const d = c.dir === 'up' ? 'is-up' : c.dir === 'down' ? 'is-down' : 'is-flat';
      const ar = c.dir === 'up' ? '▲' : c.dir === 'down' ? '▼' : '–';
      const sr = c.dir === 'up' ? 'pekar upp' : c.dir === 'down' ? 'pekar ner' : 'neutral';
      const detail = c.detail ? ` title="${escapeHtml(svNum(c.detail))}"` : '';
      return `<span class="chip ${d}"${detail}><span class="chip-ar" aria-hidden="true">${ar}</span><span class="sr-only">${sr}: </span>${escapeHtml(svNum(c.label || c.key || ''))}</span>`;
    }).join('');

    const ladHtml = briefLadderHtml(brief.ladder);
    const notes = (Array.isArray(brief.notes) ? brief.notes : []).slice(0, 3).filter(Boolean);

    // Läget nu: en rad i enkel vy (inget alls utan trade), hela kortet i Avancerat.
    const nowLine = simple ? briefNowLineHtml(brief.trade) : '';
    const tradeSec = simple ? '' : `
      <div class="brief-sec brief-sec-trade">
        <div class="brief-sec-head">
          <span>Läget nu</span>
          ${hzText ? `<span class="brief-sec-meta">${escapeHtml(hzText)}</span>` : ''}
        </div>
        ${briefTradeHtml(brief.trade)}
      </div>`;

    el.briefBody.innerHTML = `
      <div class="brief-sec brief-sec-wait" data-q="1">
        ${hasBigWait() ? qHead(1, 'Var väntar ordrarna?', 'waiting', { html: '<span class="wait-legend">STOR = 10M+ · MEDEL = 2-10M</span>' }, true) : qHead(1, 'Var väntar ordrarna?', 'waiting', 'riktiga ordrar')}
        ${briefWaitHtml()}
        ${evSrc('waiting')}
      </div>

      <div class="brief-sec brief-sec-who" data-q="2">
        ${qHead(2, 'Vem köper?', 'who', 'i boken nu')}
        <p class="brief-hint" data-simple-hide>Grönt = köpordrar, rött = säljordrar. Institutioner = stora ordrar som stått kvar minst 90 sekunder. Grupperna är ett estimat.</p>
        ${briefWhoHtml(brief.who)}
        ${evSrc('who')}
      </div>

      <div class="brief-sec brief-sec-bias" data-q="3">
        ${qHead(3, 'Vilket håll lutar det?', 'bias', hzText)}
        ${briefBiasHtml(b)}
        ${evSrc('bias')}
      </div>

      <div class="brief-sec brief-sec-plan" data-q="4">
        ${qHead(4, 'Så handlar du', 'plan', 'lägg innan')}
        <p class="brief-hint" data-simple-hide>Två ordrar: en som köper om priset faller, en som säljer om det stiger. Inget skickas automatiskt – du kopierar och lägger dem själv.</p>
        ${briefPlanHtml(brief.plan)}
        ${nowLine}
        ${evSrc('plan')}
      </div>
      ${tradeSec}

      <div class="brief-sec brief-sec-pos" data-q="5">
        ${qHead(5, 'Din basposition', 'sizing', '')}
        ${briefPosHtml(brief.who)}
        ${evSrc('sizing')}
      </div>

      <div class="brief-sec" data-simple-hide>
        <div class="brief-sec-head"><span>Scenarier</span></div>
        <p class="brief-hint" data-simple-hide>Hur ofta varje utfall skett i modellen – summan blir alltid 100 %.</p>
        <div class="brief-scen">${scenHtml}</div>
        ${headline ? `<p class="brief-headline">${escapeHtml(svNum(headline))}</p>` : ''}
      </div>

      <div class="brief-sec brief-sec-conf" data-simple-hide>
        <div class="brief-conf">
          <span class="brief-dots" role="img" aria-label="Konfidens ${confN == null ? 0 : confN} av 5">${dots}</span>
          <span class="brief-conf-text">Konfidens ${confN == null ? '–' : confN + '/5'}</span>
        </div>
        ${btNote ? `<p class="brief-backtest"><span class="hist-tag">Historik</span>${escapeHtml(btNote)}</p>` : ''}
      </div>

      ${chips ? `
      <div class="brief-sec" data-simple-hide>
        <div class="brief-sec-head"><span>Signaler</span><span class="brief-sec-meta">5 st</span></div>
        <div class="brief-chips">${chips}</div>
      </div>` : ''}

      ${ladHtml ? `
      <div class="brief-sec" data-simple-hide>
        <div class="brief-sec-head"><span>Nivåer</span><span class="brief-sec-meta">klick = kopiera pris</span></div>
        ${ladHtml}
      </div>` : ''}

      ${notes.length ? `<div class="brief-notes" data-simple-hide>${notes.map((n) => `<p>${escapeHtml(svNum(n))}</p>`).join('')}</div>` : ''}

      <details class="brief-help" data-simple-hide>
        <summary>Så läser du panelen</summary>
        <dl>
          <dt>1 Var väntar ordrarna?</dt><dd>De största riktiga ordrarna nära priset: säljare ovanför, köpare under. De kan dras tillbaka.</dd>
          <dt>2 Vem köper?</dt><dd>Hur stora och små aktörer fördelar sig mellan köp och sälj. Grupperna är ett estimat.</dd>
          <dt>3 Lutning</dt><dd>Vart modellen lutar och hur säker den är (Säkerhet: svag, måttlig eller stark). Procenten i Avancerat är hur mycket modellen väger åt det hållet – inte en uppmätt chans och ingen garanti.</dd>
          <dt>4 Så handlar du</dt><dd>Två limitordrar: KÖP om priset faller, SÄLJ om det stiger. Mellan dem gör du inget. Chansen är hur ofta priset nått så långt senaste dygnet.</dd>
          <dt>5 Din basposition</dt><dd>Om du redan äger: dubbla, behåll eller halvera.</dd>
          <dt>Etiketter</dt><dd>VERIFIERAT = riktiga ordrar. SANNOLIKT = stöds av historik. EXPERIMENTELLT = tumregel, inte testad. OKÄNT = kan inte avgöras.</dd>
          <dt>Vinst mot risk</dt><dd>Hur många kronor du kan tjäna per krona du riskerar. Under 1,0 är inte värt att ta.</dd>
          <dt>Mest handlade pris</dt><dd>Priset där mest har handlats. Priset söker sig ofta tillbaka dit.</dd>
          <dt>Nivåer</dt><dd>Priser där det finns mycket ordrar eller likvidationer. Priset söker sig ofta dit.</dd>
        </dl>
      </details>
    `;
  }

  function copyWaitRow(rowEl) {
    const pxEl = rowEl && rowEl.querySelector('.wait-px[data-price]');
    if (!pxEl) return;
    const p = pxEl.getAttribute('data-price') || '';
    copyText(p).then((ok) => showToast(ok ? `Pris ${fmtPrice(Number(p))} kopierat` : 'Kunde inte kopiera priset', 2200));
  }

  // Klick på magnetskalan kopierar priset, klick på trade-kortet kopierar hela läget.
  if (el.briefBody) {
    el.briefBody.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const wrow = e.target.closest && e.target.closest('.wait-row[role="button"]');
      if (!wrow) return;
      e.preventDefault();
      copyWaitRow(wrow);
    });
    el.briefBody.addEventListener('click', (e) => {
      const wrow = e.target.closest('.wait-row[role="button"]');
      if (wrow) {
        copyWaitRow(wrow);
        return;
      }
      const row = e.target.closest('.lad-row[data-price]');
      if (row) {
        const p = row.getAttribute('data-price') || '';
        copyText(p).then((ok) => showToast(ok ? `Pris ${fmtPrice(Number(p))} kopierat` : 'Kunde inte kopiera priset', 2200));
        return;
      }
      const pbtn = e.target.closest('[data-plan-copy]');
      if (pbtn && briefData && briefData.plan) {
        const idx = Number(pbtn.getAttribute('data-plan-copy'));
        const o = (briefData.plan.orders || [])[idx];
        if (!o) return;
        const txt = copyOrderText(o.dir, 'limitorder', bNum(o.limit), bNum(o.sl), bNum(o.tp1), bNum(o.tp2));
        const label = pbtn.textContent;
        copyText(txt).then((ok) => {
          pbtn.classList.toggle('is-done', ok);
          pbtn.textContent = ok ? 'Kopierat' : 'Kunde ej';
          showToast(ok ? `Order kopierad: ${o.dir === 'long' ? 'köp' : 'sälj'} ${fmtPrice(bNum(o.limit))}` : 'Kunde inte kopiera', 2400);
          clearTimeout(briefCopyTimer);
          briefCopyTimer = setTimeout(() => {
            if (!pbtn.isConnected) return;
            pbtn.classList.remove('is-done');
            pbtn.textContent = label;
          }, 1600);
        });
        return;
      }
      const btn = e.target.closest('[data-brief-copy]');
      if (btn && briefData && briefData.trade) {
        const t = briefData.trade;
        const txt = copyOrderText(t.dir, t.entryType === 'nu' ? 'till marknadspris ca' : 'limitorder', t.entryType === 'nu' ? (briefPx() ?? bNum(t.entry)) : bNum(t.entry), bNum(t.sl), bNum(t.tp1), bNum(t.tp2));
        copyText(txt).then((ok) => {
          btn.classList.toggle('is-done', ok);
          btn.textContent = ok ? 'Kopierat' : 'Kunde ej';
          showToast(ok ? 'Läget kopierat till urklipp' : 'Kunde inte kopiera', 2400);
          clearTimeout(briefCopyTimer);
          briefCopyTimer = setTimeout(() => {
            if (!btn.isConnected) return;
            btn.classList.remove('is-done');
            btn.textContent = 'Kopiera';
          }, 1600);
        });
      }
    });
  }

  // ---------------------------------------------------------------- Enkel / Avancerat
  // Växlar en klass på #app. Valet hålls bara i minnet (ingen localStorage).
  function applyView(simple) {
    rootEl.classList.toggle('is-simple', !!simple);
    // Magnetskalan visar färre rader i enkel vy – rita om panelen med samma data.
    if (briefData) renderBrief(briefData);
    scheduleDraw();
    if (!el.viewToggle) return;
    el.viewToggle.setAttribute('aria-pressed', simple ? 'false' : 'true');
    el.viewToggle.title = simple ? 'Visa alla paneler (Avancerat)' : 'Visa förenklad vy (Enkel vy)';
    if (el.viewToggleText) el.viewToggleText.textContent = simple ? 'Enkel vy' : 'Avancerat';
  }

  if (el.viewToggle) {
    el.viewToggle.addEventListener('click', () => applyView(!rootEl.classList.contains('is-simple')));
  }
  applyView(rootEl.classList.contains('is-simple'));

  // ---------------------------------------------------------------- publikt API
  return {
    setCandles(list) {
      candles = list || [];
      if (!candleSeries || !candles.length) return;
      // Lightweight Charts autoskalar mot all data – visa därför ett fönster på
      // ~15 h (180 staplar) så att prisskalan inte komprimeras av gamla rörelser.
      const view = candles.slice(-180);
      chartFromTime = view[0].time;
      candleSeries.setData(view.map((c) => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close })));
      volSeries.setData(view.map((c) => ({
        time: c.time,
        value: c.volume,
        color: c.close >= c.open ? 'rgba(47,224,138,0.18)' : 'rgba(255,61,104,0.18)',
      })));
      price = candles[candles.length - 1].close;
      if (el.loading) el.loading.classList.add('is-hidden');
      if (el.empty) el.empty.hidden = true;
      // Visa senaste ~96 staplarna första gången.
      try {
        const n = view.length;
        chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - 90), to: n + 30 });
      } catch (e) { /* ignoreras */ }
      scheduleDraw();
    },

    updateCandle(c) {
      if (!candleSeries || !c) return;
      const last = candles[candles.length - 1];
      if (!last || c.time !== last.time) {
        if (last && c.time < last.time) return;
        candles.push({ ...c });
        if (candles.length > 700) candles.shift();
      } else {
        candles[candles.length - 1] = { ...c };
      }
      candleSeries.update({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close });
      volSeries.update({
        time: c.time,
        value: c.volume,
        color: c.close >= c.open ? 'rgba(47,224,138,0.18)' : 'rgba(255,61,104,0.18)',
      });
      price = c.close;
      scheduleDraw();
    },

    setEMA(e20, e50) {
      if (!ema20Series) return;
      const conv = (arr) => (arr || [])
        .map((v, i) => ({ v, i }))
        .filter(({ v, i }) => Number.isFinite(v) && candles[i] && candles[i].time >= chartFromTime)
        .map(({ v, i }) => ({ time: candles[i].time, value: v }));
      ema20Series.setData(conv(e20));
      ema50Series.setData(conv(e50));
      scheduleDraw();
    },

    setWalls(list) {
      walls = list || [];
      renderWalls();
      scheduleDraw();
    },

    setLiq(model, topClusters) {
      liq = model || null;
      clusters = topClusters || [];
      const zones = (liq?.above?.length || 0) + (liq?.below?.length || 0);
      if (el.zoneCountFoot) el.zoneCountFoot.textContent = String(zones);
      scheduleDraw();
    },

    setWhichFirst(obj) {
      if (!obj) return;
      const up = obj.up;
      const down = obj.down;
      const upPct = up ? Math.abs(up.distPct) : null;
      const downPct = down ? -Math.abs(down.distPct) : null;
      if (up) {
        el.wfUpPrice.textContent = fmtPrice(up.price);
        el.wfUpPct.textContent = fmtPct(upPct, 2);
        el.wfUpNote.textContent = up.kind === 'vägg' ? 'säljvägg – köpare kan stöta' : 'säljare tvingas köpa tillbaka';
      } else {
        el.wfUpPrice.textContent = '–';
        el.wfUpPct.textContent = '–';
        el.wfUpNote.textContent = 'ingen zon nära';
      }
      if (down) {
        el.wfDownPrice.textContent = fmtPrice(down.price);
        el.wfDownPct.textContent = fmtPct(downPct, 2);
        el.wfDownNote.textContent = down.kind === 'vägg' ? 'köpvägg – säljare kan stöta' : 'köpare tvingas sälja';
      } else {
        el.wfDownPrice.textContent = '–';
        el.wfDownPct.textContent = '–';
        el.wfDownNote.textContent = 'ingen zon nära';
      }
      const us = Math.round(obj.upScore ?? 50);
      const ds = Math.round(obj.downScore ?? (100 - us));
      el.wfUpScore.textContent = `${us} / 100 attraktion`;
      el.wfDownScore.textContent = `${ds} / 100 attraktion`;
      el.wfUpBar.style.width = Math.max(2, us) + '%';
      el.wfDownBar.style.width = Math.max(2, ds) + '%';

      if (up && down) {
        const first = Math.abs(up.distPct) <= Math.abs(down.distPct) ? 'upp' : 'ner';
        const target = first === 'upp' ? up : down;
        const targetPct = first === 'upp' ? upPct : downPct;
        el.wfVerdict.innerHTML = `Närmast först: <b>${first.toUpperCase()}</b> mot ${fmtPrice(target.price)} (${fmtUsdShort(target.usd)}, ${fmtPct(targetPct, 2)}). Modellvikter: upp ${us} % / ner ${ds} %.`;
      } else if (up) {
        el.wfVerdict.innerHTML = `Endast mål uppåt: <b>${fmtPrice(up.price)}</b> (${fmtUsdShort(up.usd)}).`;
      } else if (down) {
        el.wfVerdict.innerHTML = `Endast mål nedåt: <b>${fmtPrice(down.price)}</b> (${fmtUsdShort(down.usd)}).`;
      } else {
        el.wfVerdict.textContent = 'Ingen likviditet eller vägg inom räckhåll – avvakta.';
      }
    },

    setProfile(vp) {
      profile = vp || null;
      scheduleDraw();
    },

    setSetups(list) {
      renderSetups(list || []);
    },

    setSetupGroups(groups) {
      renderSetupGroups(groups || {});
    },

    pushTrade(t) {
      if (!t) return;
      tradeN++;
      el.tradeCount.textContent = String(tradeN);
      const isBuy = t.side === 'buy';
      pushRow(el.trades, `
        <div class="trade-row ${isBuy ? 'is-buy' : 'is-sell'}">
          <span class="t-time">${fmtTime(t.ts)}</span>
          <span class="t-ex">${EX_SHORT[t.ex] || t.ex}</span>
          <span class="t-price">${isBuy ? '▲' : '▼'} ${fmtPrice1(t.price)}</span>
          <span class="t-usd">${fmtUsdShort(t.usd)}</span>
        </div>`);
    },

    pushLiq(l) {
      if (!l) return;
      liqN++;
      el.liqCount.textContent = String(liqN);
      const isLong = l.side === 'long';
      pushRow(el.liqs, `
        <div class="liq-row ${isLong ? 'is-long' : 'is-short'}">
          <span class="t-time">${fmtTime(l.ts)}</span>
          <span class="l-side" title="${isLong ? 'En köpare tvingades sälja' : 'En säljare tvingades köpa tillbaka'}">${isLong ? '▼ KÖPARE ut' : '▲ SÄLJARE ut'}</span>
          <span class="t-price">${fmtPrice1(l.price)}</span>
          <span class="l-usd">${fmtUsdShort(l.usd)}</span>
        </div>`);
    },

    setOI(o, history) {
      if (!o) return;
      oiLast = o;
      el.oiValue.textContent = fmtUsd(o.oiUsd);
      el.oiBtc.textContent = (o.oiBtc ? nf0.format(o.oiBtc) : '–') + ' BTC';
      if (el.metaOi) el.metaOi.textContent = fmtUsdShort(o.oiUsd);
      if (history) {
        oiHistory = history;
        drawSpark();
      }
    },

    setMarket(m) {
      if (!m) return;
      market = m;
      const t = m.trend || 'NEUTRAL';
      el.trend.textContent = t === 'BULLISH' ? '▲ STIGANDE' : t === 'BEARISH' ? '▼ FALLANDE' : 'SIDLEDES';
      el.trend.className = 'trend ' + (t === 'BULLISH' ? 'is-bull' : t === 'BEARISH' ? 'is-bear' : 'is-neutral');
      el.atr.textContent = fmtPct(m.atrPct, 2, false);
      if (Number.isFinite(m.oiChange1hPct)) {
        el.oi1h.textContent = 'Öppna pos. 1 h ' + fmtPct(m.oiChange1hPct, 2);
        el.oi1h.className = 'chg-chip ' + (m.oiChange1hPct >= 0 ? 'is-pos' : 'is-neg');
      }
      if (Number.isFinite(m.oiChange24hPct)) {
        el.oi24h.textContent = 'Öppna pos. 24 h ' + fmtPct(m.oiChange24hPct, 2);
        el.oi24h.className = 'chg-chip ' + (m.oiChange24hPct >= 0 ? 'is-pos' : 'is-neg');
      }
      const oiTxt = Number.isFinite(m.oiChange1hPct) ? `Öppna positioner ${fmtPct(m.oiChange1hPct, 2)} senaste timmen` : 'Data om öppna positioner saknas';
      const note = t === 'BULLISH'
        ? `${oiTxt}. Högre toppar och stigande snittlinjer – köparna har initiativet, men var försiktig nära säljväggar.`
        : t === 'BEARISH'
          ? `${oiTxt}. Lägre toppar och fallande snittlinjer – säljarna har initiativet, var försiktig nära köpväggar.`
          : `${oiTxt}. Sidledes rörelse – väggar och zoner kan ge falska utbrott åt båda håll.`;
      el.marketNote.textContent = note;
    },

    setStatus(map) {
      if (!map) return;
      updateStatusSummary(map);
      const rows = STATUS_ORDER.filter((k) => map[k]).map((k) => {
        const s = map[k];
        const age = s.lastTs ? Math.max(0, Math.round((Date.now() - s.lastTs) / 1000)) : null;
        return `
          <li>
            <span class="dot ${s.ok ? 'dot-live' : 'dot-err'}"></span>
            <span class="s-name">${EX_LABEL[k]}</span>
            <span class="s-msg" title="${escapeHtml(s.msg || '')}">${s.ok ? (s.msg && s.msg !== 'OK' ? escapeHtml(s.msg) : 'Igång') : 'EJ TILLGÄNGLIG'}${s.ok && age != null && age > 20 ? ' · ' + age + 's' : ''}</span>
          </li>`;
      });
      el.statusList.innerHTML = rows.join('') || '<li><span class="dot dot-gray"></span> Ingen status</li>';
    },

    setPrice(p, pct) {
      if (!Number.isFinite(p)) return;
      price = p;
      const str = nf1.format(p);
      const [intPart, decPart] = str.split(',');
      el.price.innerHTML = `${intPart}${decPart ? '<span class="dec">,' + decPart + '</span>' : ''}`;
      if (Number.isFinite(pct)) {
        changePct = pct;
        el.change.textContent = fmtPct(pct, 2);
        el.change.classList.toggle('is-neg', pct < 0);
      }
      el.metaUpdated.textContent = fmtTime(Date.now());
      scheduleDraw();
    },

    setMeta(meta) {
      if (!meta) return;
      if (Number.isFinite(meta.high24h)) el.metaHigh.textContent = fmtPrice(meta.high24h);
      if (Number.isFinite(meta.low24h)) el.metaLow.textContent = fmtPrice(meta.low24h);
      if (Number.isFinite(meta.spread)) {
        // Cross-venue-spread kan bli negativ (bästa bud/ask från olika börser) – visa då streck.
        el.metaSpread.textContent = meta.spread >= 0 ? '$' + nf1.format(meta.spread) : 'korsbörs';
        el.metaSpread.classList.toggle('is-neg', meta.spread < 0);
      }
      if (Number.isFinite(meta.change24h)) {
        el.change.textContent = fmtPct(meta.change24h, 2);
        el.change.classList.toggle('is-neg', meta.change24h < 0);
      }
    },

    setTimeframeLabel(tf) {
      if (el.heroTf) el.heroTf.textContent = String(tf).toUpperCase();
      if (el.footLeft) el.footLeft.textContent = `OKX BTC-USDT-SWAP · ${tf}`;
    },

    setLoading(on, text) {
      if (!el.loading) return;
      el.loading.classList.toggle('is-hidden', !on);
      if (text) el.loading.innerHTML = '<span class="spinner"></span> ' + escapeHtml(text);
    },

    setChartEmpty(on) {
      if (!el.empty) return;
      // Visa aldrig "Ingen data" om vi redan har candles i grafen.
      if (on && candles.length) { el.empty.hidden = true; return; }
      el.empty.hidden = !on;
    },

    setAlarm(on) {
      alarmOn = !!on;
      el.alarmBtn.classList.toggle('is-on', alarmOn);
      el.alarmBtn.setAttribute('aria-pressed', alarmOn ? 'true' : 'false');
      el.alarmText.textContent = alarmOn ? 'På' : 'Av';
    },

    // Logg över lägesväxlingar (nyast först). Ritas i positionskortet.
    setSizingLog(list) {
      // Poster utan tidsstämpel får mottagningstiden så raden alltid kan visas
      // (även efter ett tyst byte, loud:false).
      const now = Date.now();
      sizingLog = Array.isArray(list)
        ? list.filter(Boolean).slice(0, 5).map((it) => {
          if (bNum(it.at) != null) return it;
          if (!logSeen.has(it)) logSeen.set(it, now);
          return { ...it, at: logSeen.get(it) };
        })
        : [];
      if (briefData) renderBrief(briefData);
    },

    // Statusrad under "Skicka till bot" för plan.orders[idx]. Tom text tar bort raden.
    // Hålls kvar mellan omritningar i 30 s, så länge orderns limitpris inte ändras.
    setSendNote(idx, text) {
      const i = Number(idx);
      if (!Number.isInteger(i) || i < 0) return;
      const txt = text == null ? '' : String(text);
      const o = briefData && briefData.plan && Array.isArray(briefData.plan.orders) ? briefData.plan.orders[i] : null;
      if (!txt || !o) sendNotes.delete(i);
      else sendNotes.set(i, { text: txt, at: Date.now(), limit: bNum(o.limit) });
      const nodes = el.briefBody ? el.briefBody.querySelectorAll(`[data-plan-note="${i}"]`) : [];
      nodes.forEach((n) => { n.textContent = txt && o ? txt : ''; });
      if (txt && o) {
        const stamp = sendNotes.get(i).at;
        setTimeout(() => {
          const n = sendNotes.get(i);
          if (n && n.at !== stamp) return;
          sendNotes.delete(i);
          if (el.briefBody) el.briefBody.querySelectorAll(`[data-plan-note="${i}"]`).forEach((x) => { x.textContent = ''; });
        }, SEND_NOTE_MS + 50);
      }
    },

    // Stämpel i panelhuvudet. Billig: ritar inte om panelen (anropas ~2 ggr/s).
    touchBrief(ts) {
      if (!stampEl || !stampEl.isConnected) stampEl = rootEl.querySelector('#briefStamp') || document.getElementById('briefStamp');
      if (!stampEl) return;
      const t = bNum(ts) ?? Date.now();
      let hms;
      try { hms = STAMP_FMT.format(new Date(t)); } catch (e) { hms = fmtTime(t); }
      const txt = 'Uppdaterad kl ' + hms;
      if (stampEl.textContent !== txt) stampEl.textContent = txt;
    },

    // Beslut-panelen. Tål null/partiell Brief – visar då vänteläget.
    setBrief(brief) {
      renderBrief(brief);
      scheduleDraw();
    },

    // Enkel vy (true) eller Avancerat (false). Hålls i minnet under sessionen.
    setView(simple) {
      applyView(!!simple);
    },

    showMock(on) {
      if (el.mockFlag) el.mockFlag.hidden = !on;
    },

    toast: showToast,
    redraw: scheduleDraw,
  };
}
