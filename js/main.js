// js/main.js – kopplar ihop feeds (eller mock) med analytics och UI.
// All state hålls i minnet. Ingen localStorage/sessionStorage/cookie.

import { createUI } from './ui.js';

const params = new URLSearchParams(window.location.search);
const useMock = params.get('mock') === '1';

const appEl = document.getElementById('app');
const ui = createUI(appEl, {
  onTimeframe(tf) {
    switchTimeframe(tf);
  },
  onBucket(n) {
    state.bucket = n;
    if (feeds && feeds.setBucket) feeds.setBucket(n);
    if (state.lastBook) recomputeBook(state.lastBook);
  },
  onMinWall(n) {
    state.minWall = n;
    if (state.lastBook) recomputeBook(state.lastBook);
  },
  onAlarm(on, pct) {
    alarm.enabled = on;
    alarm.pct = pct;
    if (on) { ensureAudio(); ensureNotify(); }
  },
});

// Två lägen. Skillnaden sitter i analytics (band, måltak, horisont) och i vilken
// tidsram och minsta vägg som används. Allt annat är gemensamt.
const MODES = {
  intraday: { tf: '5m', minWall: 1_500_000 },
  swing: { tf: '1h', minWall: 5_000_000 },
};
const TF_SEC = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600 };

const state = {
  mode: 'intraday',
  tf: '5m',
  bucket: 10,
  minWall: 1_500_000,
  candles: [],
  oiHistory: [],
  lastBook: null,
  walls: [],
  liq: null,
  clusters: [],
  profile: null,
  oi: null,
  tracker: null,
  change24h: null,
  lastLiqAt: 0,
  setupsSig: '',
  market: null,
  lastWf: null,
  flow: null,
  bookStats: null,
  targets: [],
  studs: [],
  briefSig: '',
  lastBriefAt: 0,
};

const alarm = { enabled: false, pct: 0.2, lastAt: 0, lastKey: '', audio: null };

ui.showMock(useMock);
ui.setTimeframeLabel(state.tf);

let feeds = null;
let analytics = null;
let candleEmaTimer = null;

function onFeedError(err) {
  console.error('[liqmonitor] feed-fel', err);
  ui.setLoading(false);
  // En enskild källa kan fela (t.ex. CORS) utan att candles saknas.
  if (!state.candles.length) ui.setChartEmpty(true);
}

function ensureAudio() {
  if (alarm.audio) return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) alarm.audio = new Ctx();
  } catch (e) { /* ljud saknas */ }
}

function playPip() {
  const ac = alarm.audio;
  if (!ac) return;
  try {
    if (ac.state === 'suspended') ac.resume();
    const now = ac.currentTime;
    const beep = (t, freq, dur) => {
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.18, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(gain).connect(ac.destination);
      osc.start(t);
      osc.stop(t + dur + 0.02);
    };
    beep(now, 880, 0.13);
    beep(now + 0.17, 1320, 0.16);
  } catch (e) { /* ignoreras */ }
}

function ensureNotify() {
  try {
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
  } catch (e) { /* ignoreras */ }
}

function notify(title, body) {
  try {
    if ('Notification' in window && Notification.permission === 'granted') {
      new Notification(title, { body, tag: 'liqmonitor', silent: false });
    }
  } catch (e) { /* ignoreras */ }
}

const SIZING_WORD = { dubbla: 'DUBBLA', behal: 'BEHÅLL', halvera: 'HALVERA' };

function fireSizingAlert(ev, sizing) {
  const to = SIZING_WORD[ev.to] || ev.to;
  const from = SIZING_WORD[ev.from] || ev.from;
  const why = sizing && sizing.text ? ' ' + sizing.text : '';
  const line = `Position: ${to} (var ${from}).${why}`;
  state.sizingLog = [{ at: ev.at, from: ev.from, to: ev.to }, ...state.sizingLog].slice(0, 5);
  if (ui && typeof ui.setSizingLog === 'function') ui.setSizingLog(state.sizingLog);
  if (!ev.loud) return;
  ensureAudio();
  playPip();
  ui.toast('LARM · ' + line, 8000);
  notify('Likviditetsmonitor – position', line);
}

// ------------------------------------------------------------------ läge
// Växla mellan intradag och swing: byter tidsram, minsta väggstorlek och låter
// analytics räkna med det lägets band, måltak och horisont.
function setSegActive(id, attr, value) {
  const seg = document.getElementById(id);
  if (!seg) return;
  seg.querySelectorAll('button[' + attr + ']').forEach((b) => {
    const on = b.getAttribute(attr) === String(value);
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function updateModePill() {
  const pill = document.getElementById('modePill');
  if (!pill) return;
  const label = state.mode === 'swing' ? 'SWING' : 'INTRADAG';
  pill.textContent = label + ' · ' + state.tf;
  pill.setAttribute('aria-label', 'Byt handelsläge, nu ' + label.toLowerCase());
  pill.classList.toggle('is-swing', state.mode === 'swing');
}

function switchTimeframe(tf) {
  if (!feeds) return;
  const next = TF_SEC[tf] ? tf : '5m';
  state.tf = next;
  state.candles = [];
  state.oiHistory = [];
  state.tracker = analytics.createWallTracker();
  if (typeof analytics.createFlowTracker === 'function') state.flow = analytics.createFlowTracker();
  state.liq = null;
  state.clusters = [];
  state.lastWf = null;
  state.briefSig = '';
  ui.setTimeframeLabel(next);
  updateModePill();
  ui.setLoading(true, `Laddar ${next}-ljus …`);
  try { feeds.setTimeframe(next); } catch (e) { onFeedError(e); }
}

function applyMode(key, opts = {}) {
  const mode = MODES[key] ? key : 'intraday';
  if (state.mode === mode && !opts.force) return;
  state.mode = mode;
  const m = MODES[mode];
  state.minWall = m.minWall;
  setSegActive('modeSeg', 'data-mode', mode);
  setSegActive('tfSeg', 'data-tf', m.tf);
  setSegActive('minWallSeg', 'data-minwall', m.minWall);
  updateModePill();
  const tfChanged = state.tf !== m.tf;
  if (tfChanged) switchTimeframe(m.tf);
  else if (state.lastBook) recomputeBook(state.lastBook);
  state.briefSig = '';
  computeBrief(true);
  return { mode, tf: state.tf, minWall: state.minWall };
}

const modeSeg = document.getElementById('modeSeg');
if (modeSeg) {
  modeSeg.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (btn) applyMode(btn.getAttribute('data-mode'));
  });
}
// Samma växling från panelen, så att man kan byta läge där man läser besluten.
const modePill = document.getElementById('modePill');
if (modePill) {
  modePill.addEventListener('click', () => applyMode(state.mode === 'swing' ? 'intraday' : 'swing'));
}

// --------------------------------------------------- bot: lämna över underlag
// Appen skickar aldrig en order till en börs. Den bygger ett underlag ur samma
// siffror som panelen visar och lämnar det vidare: till en adress som du själv
// anger (?bot=https://…), till telefonens delningsmeny eller till urklipp.
// Ordern läggs av boten eller av dig.
function botEndpoint() {
  const raw = params.get('bot');
  if (!raw) return '';
  try {
    const u = new URL(raw, window.location.href);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return u.href;
  } catch (e) {
    return '';
  }
}

function ticketNote(idx, msg) {
  // ui äger noten och håller kvar den mellan omritningar. Finns ingen sådan
  // metod skrivs raden direkt i DOM:en (försvinner då vid nästa Brief).
  if (ui && typeof ui.setSendNote === 'function') {
    ui.setSendNote(idx, msg);
    return;
  }
  const list = document.querySelectorAll(`[data-plan-note="${idx}"]`);
  for (const el of list) el.textContent = msg;
}

function clockSv() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

async function copyPlain(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) { /* faller vidare till inget */ }
  return false;
}

async function sendTicket(idx) {
  const brief = state.brief;
  if (!brief) {
    ticketNote(idx, 'Ingen färsk Brief ännu — väntar på data.');
    return { ok: false, how: 'none' };
  }
  const t = safe(() => analytics.orderTicket(brief, idx, { now: new Date().toISOString() }), null);
  if (!t || !t.ok) {
    ticketNote(idx, (t && t.reason) || 'Kunde inte bygga underlaget.');
    return { ok: false, how: 'none' };
  }
  const url = botEndpoint();
  // Ett underlag som boten inte tog emot får aldrig se ut som skickat. Vi gör
  // ett enda försök (aldrig om), och faller då tillbaka på urklipp.
  let botFail = '';
  if (url) {
    ticketNote(idx, 'Skickar till boten …');
    try {
      const res = await fetch(url, {
        method: 'POST',
        mode: 'cors',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify(t.json),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      ticketNote(idx, `Skickat till boten ${clockSv()}`);
      ui.toast('Underlag skickat till boten', 3200);
      return { ok: true, how: 'bot' };
    } catch (e) {
      const m = /HTTP (\d+)/.exec(String((e && e.message) || ''));
      botFail = m ? `Boten svarade ${m[1]}` : 'Boten svarade inte';
    }
  }
  if (!botFail && navigator.share) {
    try {
      await navigator.share({ text: t.text });
      ticketNote(idx, `Delat ${clockSv()}`);
      return { ok: true, how: 'share' };
    } catch (e) { /* avbruten delning: kopiera i stället */ }
  }
  const ok = await copyPlain(t.text);
  const copyMsg = ok ? 'kopierade i stället.' : 'kunde inte kopiera underlaget.';
  ticketNote(idx, botFail ? `${botFail} — ${copyMsg}` : (ok ? 'Kopierat — klistra in i boten.' : 'Kunde inte kopiera underlaget.'));
  ui.toast(botFail ? `${botFail} — underlaget kopierades` : (ok ? 'Underlag kopierat' : 'Kunde inte kopiera'), 3000);
  return { ok, how: 'copy' };
}

// ------------------------------------------------------ Grok direkt i panelen
// Nyckeln ligger bara i minnet: aldrig i storage, aldrig i adressen. Appen
// skickar underlaget till api.x.ai och visar svaret. Grok kan inte lägga ordrar.
const GROK_URL = 'https://api.x.ai/v1/chat/completions';
const GROK_MODEL = 'grok-4.7';
const GROK_SYSTEM = [
  'Du är orderassistent i en svensk BTC-panel. Du får ett orderunderlag med limitpris, vinstnivåer, stopp, risk/vinstdel, väggstorlek och chans.',
  'Svara på svenska, kort och konkret, högst 120 ord.',
  'Bekräfta bara siffror som står i underlaget. Hitta inte på nivåer, chanser eller ordrar.',
  'Du kan inte lägga, ändra eller stänga ordrar och får aldrig påstå att en order är lagd. Ber användaren dig lägga en order säger du att du bara kan granska underlaget.',
  'Saknas ett fält säger du det. Avsluta med en rad som börjar med KONTROLL: och den enda sak du vill att användaren bekräftar.',
].join(' ');

const gEl = {
  sheet: document.getElementById('grokSheet'),
  backdrop: document.getElementById('grokBackdrop'),
  log: document.getElementById('grokLog'),
  keyForm: document.getElementById('grokKeyForm'),
  key: document.getElementById('grokKey'),
  form: document.getElementById('grokForm'),
  input: document.getElementById('grokInput'),
  close: document.getElementById('grokClose'),
  mode: document.getElementById('grokMode'),
  copy: document.getElementById('grokCopy'),
  share: document.getElementById('grokShare'),
  send: document.getElementById('grokSend'),
};
const grok = { key: '', msgs: [], ticket: null, idx: null, busy: false };

function grokMode(text, live) {
  if (!gEl.mode) return;
  gEl.mode.textContent = text;
  gEl.mode.classList.toggle('tag-live', !!live);
  gEl.mode.classList.toggle('tag-est', !live);
}

function grokBubble(role, text, label) {
  if (!gEl.log) return;
  const wrap = document.createElement('div');
  wrap.className = `grok-msg is-${role}`;
  const who = document.createElement('span');
  who.className = 'grok-who';
  who.textContent = label || (role === 'user' ? 'Du' : 'Grok');
  const body = document.createElement('p');
  body.className = 'grok-text';
  body.textContent = text;
  wrap.append(who, body);
  gEl.log.append(wrap);
  gEl.log.scrollTop = gEl.log.scrollHeight;
}

function refreshGrokMode() {
  if (grok.key) {
    grokMode('KOPPLAD', true);
    if (gEl.keyForm) gEl.keyForm.hidden = true;
  } else {
    grokMode('EJ KOPPLAD', false);
    if (gEl.keyForm) gEl.keyForm.hidden = false;
  }
}

// Fast exempel på hur Grok svarar, byggt ur underlagets egna siffror. Märks
// tydligt som exempel så att det aldrig förväxlas med ett riktigt svar.
function grokDemo(t) {
  // Samma sifferformat som panelen: tusentalsavstånd och svenska decimaler.
  const num = (v) => (v == null ? '' : Number(v).toLocaleString('sv-SE', { minimumFractionDigits: 1, maximumFractionDigits: 1 }));
  const pct = (v) => (v == null ? '' : `${v > 0 ? '+' : '−'}${Math.abs(Number(v)).toLocaleString('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} %`);
  const delar = [`${t.sideWord} vid ${num(t.entry)}`];
  if (t.stop != null) delar.push(`stopp ${num(t.stop)} (${pct(t.stopPct)})`);
  if (t.tp1 != null) delar.push(`mål ${num(t.tp1)} (${pct(t.tp1Pct)})`);
  if (t.tp2 != null) delar.push(`mål 2 ${num(t.tp2)}`);
  const rr = t.rr == null ? '' : ` Risk/vinstdel ${Number(t.rr).toLocaleString('sv-SE', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}:1.`;
  const rad = `Jag läser underlaget: ${delar.join(', ')}.${rr} Det är de siffror jag kan bekräfta. Jag lägger inga ordrar.`;
  grokBubble('bot', rad, 'Grok (exempel)');
  grokBubble('note', 'Exempel på svar, fast text. Koppla din xAI-nyckel så svarar Grok på riktigt.', 'Exempel');
}

async function sendGrok(text) {
  if (grok.busy) return { ok: false };
  if (!grok.key) {
    refreshGrokMode();
    if (gEl.key) gEl.key.focus();
    return { ok: false, reason: 'no-key' };
  }
  grok.busy = true;
  grokMode('TÄNKER', false);
  if (gEl.send) gEl.send.disabled = true;
  const msgs = [{ role: 'system', content: GROK_SYSTEM }];
  for (const m of grok.msgs) msgs.push(m);
  msgs.push({ role: 'user', content: text });
  try {
    const res = await fetch(GROK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${grok.key}` },
      body: JSON.stringify({ model: GROK_MODEL, messages: msgs, temperature: 0.2, max_tokens: 400 }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    const answer = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    if (!answer) throw new Error('tomt svar');
    grok.msgs.push({ role: 'user', content: text }, { role: 'assistant', content: answer });
    grokBubble('bot', answer);
    grokMode('KOPPLAD', true);
    return { ok: true, answer };
  } catch (e) {
    const code = (/HTTP (\d+)/.exec(String((e && e.message) || '')) || [])[1];
    const why = code === '401' ? 'Nyckeln fungerar inte.'
      : code === '403' ? 'Nyckeln får inte användas här.'
      : code === '402' ? 'Kontot har ingen kredit kvar.'
      : code === '429' ? 'För många anrop — vänta en stund.'
      : 'Inget svar från Grok.';
    grokBubble('err', why);
    if (code === '401') {
      // Fel nyckel ska gå att byta direkt: rensa och visa nyckelfältet igen.
      grok.key = '';
      refreshGrokMode();
      grokMode('NYCKELN FUNGERAR INTE', false);
    } else {
      grokMode('FEL', false);
    }
    return { ok: false, reason: why };
  } finally {
    grok.busy = false;
    if (gEl.send) gEl.send.disabled = false;
  }
}

function openGrok(idx) {
  const brief = state.brief;
  if (!brief) { ui.toast('Ingen färsk Brief ännu', 2400); return false; }
  const t = safe(() => analytics.orderTicket(brief, idx, { now: new Date().toISOString() }), null);
  if (!t || !t.ok) {
    ticketNote(idx, (t && t.reason) || 'Kunde inte bygga underlaget.');
    return false;
  }
  grok.ticket = t;
  grok.idx = idx;
  grok.msgs = [];
  if (gEl.log) gEl.log.textContent = '';
  grokBubble('user', t.text, 'Underlag');
  if (gEl.sheet) gEl.sheet.hidden = false;
  if (gEl.backdrop) gEl.backdrop.hidden = false;
  document.body.classList.add('is-sheet');
  refreshGrokMode();
  if (grok.key) sendGrok(t.text);
  else grokDemo(t);
  if (gEl.input) setTimeout(() => gEl.input.focus(), 60);
  return true;
}

function closeGrok() {
  if (gEl.sheet) gEl.sheet.hidden = true;
  if (gEl.backdrop) gEl.backdrop.hidden = true;
  document.body.classList.remove('is-sheet');
}

if (gEl.close) gEl.close.addEventListener('click', closeGrok);
if (gEl.backdrop) gEl.backdrop.addEventListener('click', closeGrok);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && gEl.sheet && !gEl.sheet.hidden) closeGrok();
});
if (gEl.keyForm) {
  gEl.keyForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = gEl.key ? gEl.key.value.trim() : '';
    if (!v) return;
    grok.key = v;
    if (gEl.key) gEl.key.value = '';
    refreshGrokMode();
    if (grok.ticket) sendGrok(grok.ticket.text);
  });
}
if (gEl.form) {
  gEl.form.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = gEl.input ? gEl.input.value.trim() : '';
    if (!q) return;
    grokBubble('user', q);
    if (gEl.input) gEl.input.value = '';
    sendGrok(q);
  });
}
if (gEl.copy) {
  gEl.copy.addEventListener('click', async () => {
    if (!grok.ticket) return;
    const good = await copyPlain(grok.ticket.text);
    ui.toast(good ? 'Underlaget kopierat' : 'Kunde inte kopiera', 2400);
  });
}
if (gEl.share) {
  gEl.share.addEventListener('click', async () => {
    if (!grok.ticket || !navigator.share) { ui.toast('Delning finns inte här', 2200); return; }
    try { await navigator.share({ text: grok.ticket.text }); } catch (e) { /* avbruten */ }
  });
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-plan-send]');
  if (!b) return;
  const idx = Number(b.getAttribute('data-plan-send'));
  // Egen botadress utan nyckel går före chatten, annars öppnas Grok-panelen.
  if (botEndpoint() && !grok.key) { sendTicket(idx); return; }
  openGrok(idx);
});

// Är en botadress redan satt behövs tipset i sidfoten inte.
const botHintEl = document.getElementById('botHint');
if (botHintEl && botEndpoint()) botHintEl.hidden = true;

// ------------------------------------------------------------------ analytics
function safe(fn, fallback) {
  try {
    return fn();
  } catch (e) {
    console.warn('[liqmonitor] analytics-fel', e);
    return fallback;
  }
}

function computeEmas() {
  if (!analytics || !state.candles.length) return;
  const closes = state.candles.map((c) => c.close);
  const e20 = safe(() => analytics.ema(closes, 20), []);
  const e50 = safe(() => analytics.ema(closes, 50), []);
  ui.setEMA(e20, e50);
}

function computeProfile() {
  if (!analytics || !state.candles.length) return;
  state.profile = safe(() => analytics.volumeProfile(state.candles, 48), null);
  if (state.profile) ui.setProfile(state.profile);
}

function computeLiq() {
  if (!analytics || !state.candles.length) return;
  const price = state.lastBook?.mid ?? state.candles[state.candles.length - 1].close;
  const model = safe(() => analytics.estimateLiqZones(state.candles, state.oiHistory, price), null);
  if (!model) return;
  state.liq = model;
  // Etiketter i grafen: topkluster inom ±3 % (extrema 5x-zoner längre bort
  // visas inte som etiketter men finns kvar i modellen).
  const inBand = (z) => Math.abs(z.price / price - 1) <= 0.03;
  const up = safe(() => analytics.topClusters((model.above || []).filter(inBand), 3), []);
  const down = safe(() => analytics.topClusters((model.below || []).filter(inBand), 3), []);
  state.clusters = [...(up || []), ...(down || [])]
    .sort((a, b) => (b.usd || 0) - (a.usd || 0))
    .slice(0, 3);
  ui.setLiq(model, state.clusters);
  state.lastLiqAt = Date.now();
}

function computeMarket() {
  if (!analytics || !state.candles.length) return;
  const m = safe(() => analytics.marketState(state.candles, state.oiHistory && state.oiHistory.source === 'proxy' ? [] : state.oiHistory), null);
  if (m) {
    state.market = m;
    ui.setMarket(m);
  }
}

function computeMeta() {
  const cs = state.candles;
  if (!cs.length) return;
  const last = cs[cs.length - 1];
  const dayAgo = last.time - 86400;
  let ref = cs[0];
  for (const c of cs) { if (c.time <= dayAgo) ref = c; }
  const win = cs.filter((c) => c.time >= dayAgo);
  const high = Math.max(...win.map((c) => c.high));
  const low = Math.min(...win.map((c) => c.low));
  const pct = ref && ref.close ? ((last.close / ref.close) - 1) * 100 : null;
  state.change24h = pct;
  ui.setMeta({ high24h: high, low24h: low, change24h: pct });
}

function recomputeBook(book) {
  if (!analytics) return;
  // Swing tittar längre bort (5 % av priset), intradag håller sig nära (3 %).
  const walls = safe(() => analytics.detectWalls(book, {
    minUsd: state.minWall,
    rangePct: state.mode === 'swing' ? 0.05 : 0.03,
  }), []) || [];
  const tracked = safe(() => state.tracker.update(walls, book.mid, book.ts), walls) || walls;
  state.walls = tracked;
  ui.setWalls(tracked);

  const model = state.liq || { above: [], below: [], maxUsd: 1 };
  const wf = safe(() => analytics.whichFirst(book.mid, model, tracked), null);
  if (wf) {
    state.lastWf = wf;
    ui.setWhichFirst(wf);
  }
  // Huvudidéer: gå med priset mot väggen/zonen och ta vinsten före målet.
  const targets = typeof analytics.towardTargetIdeas === 'function'
    ? safe(() => analytics.towardTargetIdeas(book.mid, wf || { up: null, down: null }, tracked, model, state.market), []) || []
    : [];
  // Studs-idéer: tradas mot väggen (setupIdeas, kind 'studs').
  const studs = safe(() => analytics.setupIdeas(book.mid, tracked, model, state.market ? { atrPct: state.market.atrPct } : {}), []) || [];
  const sigOf = (list) => list.map((s) => [s.kind, s.dir, s.entry, s.sl, s.tp1, s.tp2, s.rr, s.label].join('|')).join('~');
  const setupsSig = sigOf(targets) + '#' + sigOf(studs);
  if (setupsSig !== state.setupsSig) {
    state.setupsSig = setupsSig;
    ui.setSetupGroups({ targets, studs });
  }

  state.targets = targets;
  state.studs = studs;
  if (typeof analytics.bookStats === 'function') {
    state.bookStats = safe(() => analytics.bookStats(book, 0.5), null);
  }

  const spread = (book.asks?.[0]?.price ?? 0) - (book.bids?.[0]?.price ?? 0);
  ui.setMeta({ spread });
  ui.setPrice(book.mid, state.change24h);
  checkAlarm(book.mid, tracked);
  computeBrief();
}

// Larm för positionsguiden: växlar läget till DUBBLA/HALVERA efter bekräftelse.
state.sizing = { last: null, at: 0, cand: null, candAt: 0 };
state.sizingLog = [];

// Beslutslagret: en lutning, en rekommenderad trade, en sannolikhetsfördelning.
// Mätpunkter för QA: hur lång tid går från ny orderbok till att panelen är uppdaterad?
const timing = { bookAt: 0, briefAt: 0, renderAt: 0, lastMs: null, maxMs: 0, n: 0, pending: false, log: [] };
// Räkna om högst två gånger per sekund. Ett hoppat anrop körs i efterhand
// (trailing), så panelen aldrig ligger mer än BRIEF_MIN_MS efter orderboken.
const BRIEF_MIN_MS = 500;
let briefTimer = null;

function computeBrief(force) {
  if (!analytics || typeof analytics.buildBrief !== 'function') return;
  const price = state.lastBook?.mid ?? (state.candles.length ? state.candles[state.candles.length - 1].close : null);
  if (!Number.isFinite(price)) return;
  const now = Date.now();
  const wait = BRIEF_MIN_MS - (now - state.lastBriefAt);
  if (!force && wait > 0) {
    if (!briefTimer) {
      briefTimer = setTimeout(() => { briefTimer = null; computeBrief(); }, wait + 5);
    }
    return;
  }
  if (briefTimer) { clearTimeout(briefTimer); briefTimer = null; }
  const brief = safe(() => analytics.buildBrief({
    price,
    candles: state.candles,
    liq: state.liq,
    walls: state.walls,
    wf: state.lastWf || null,
    market: state.market,
    flow: state.flow ? state.flow.stats(900_000) : null,
    bookStats: state.bookStats,
    profile: state.profile,
    book: state.lastBook || null,
    tfSec: TF_SEC[state.tf] || 300,
    mode: state.mode,
    candidates: { targets: state.targets || [], studs: state.studs || [] },
  }), null);
  if (!brief) return;
  state.lastBriefAt = now;
  state.brief = brief; // senaste Brief, läses av QA via window.__liq.state.brief

  // Positionslarm: kräver att det nya läget håller i 60 s och 3 min karens.
  // Ligger före signaturkollen, annars skulle bekräftelsen aldrig hinna räknas.
  const sz = brief.who && brief.who.sizing;
  if (sz && sz.action) {
    const r = safe(() => analytics.sizingEvent(state.sizing, sz.action, Date.now(), { confirmMs: 60_000, cooldownMs: 180_000 }), null);
    if (r) {
      state.sizing = r.state;
      if (r.event) fireSizingAlert(r.event, sz);
    }
  }
  // Rita bara om när något väsentligt ändrats (annars flimrar panelen varje sekund).
  const sig = [
    brief.bias && brief.bias.dir, brief.bias && brief.bias.conviction,
    brief.trade && brief.trade.label, brief.trade && brief.trade.entry, brief.trade && brief.trade.sl,
    brief.trade && brief.trade.tp1, brief.trade && brief.trade.rr, brief.noTrade,
    brief.scenarios && brief.scenarios.map((x) => x.prob).join(','),
    brief.chips && brief.chips.map((c) => c.dir).join(''),
    brief.ladder && brief.ladder.rows.map((r) => r.price).join(','),
    brief.plan && brief.plan.orders.map((o) => o.dir + o.limit).join(','),
    brief.who && brief.who.sizing && brief.who.sizing.action,
    brief.who && brief.who.rows.map((r) => r.ratio).join(','),
    // Fråga 1: pris + storlek avrundad till 0,1 MUSD, annars flimrar raden.
    brief.waiting && ['sell', 'buy'].map((k) => {
      const w = brief.waiting[k];
      return w ? w.price + ':' + Math.round((w.usd || 0) / 1e5) : '-';
    }).join(','),
    brief.plan && brief.plan.orders.map((o) => (o.reach && o.reach.pct != null ? o.reach.pct : '-') + ':' + o.tp1 + ':' + o.sl).join(','),
    brief.plan && brief.plan.idle && brief.plan.idle.text,
    brief.bias && brief.bias.short,
    brief.evidence && Object.keys(brief.evidence).map((k) => brief.evidence[k] && brief.evidence[k].label).join(','),
  ].join('|');
  const done = () => {
    const t = Date.now();
    timing.briefAt = now;
    timing.renderAt = t;
    // Bara första omräkningen efter en ny orderbok räknas som svarstid.
    if (timing.pending) {
      timing.pending = false;
      timing.lastMs = t - timing.bookAt;
      timing.maxMs = Math.max(timing.maxMs, timing.lastMs);
      timing.n += 1;
      timing.log.push({ bookAt: timing.bookAt, renderAt: t, ms: timing.lastMs });
      if (timing.log.length > 300) timing.log.shift();
    }
    // Stämpeln visar att panelen är färsk även när inget behövde ritas om.
    if (typeof ui.touchBrief === 'function') ui.touchBrief(t);
  };
  if (sig === state.briefSig && !force) { done(); return; }
  state.briefSig = sig;
  ui.setBrief(brief);
  done();
}

function checkAlarm(price, walls) {
  if (!alarm.enabled) return;
  const near = [];
  for (const w of walls) {
    if (w.status === 'dragen') continue;
    if (Math.abs(w.distPct) <= alarm.pct) near.push({ key: 'w' + w.id, price: w.price, kind: 'vägg', usd: w.usd });
  }
  for (const z of state.clusters) {
    const d = ((z.price - price) / price) * 100;
    if (Math.abs(d) <= alarm.pct) near.push({ key: 'z' + z.price, price: z.price, kind: 'likvidationszon', usd: z.usd });
  }
  if (!near.length) return;
  near.sort((a, b) => Math.abs(a.price - price) - Math.abs(b.price - price));
  const n = near[0];
  const now = Date.now();
  if (n.key === alarm.lastKey && now - alarm.lastAt < 90_000) return;
  if (now - alarm.lastAt < 15_000) return;
  alarm.lastAt = now;
  alarm.lastKey = n.key;
  const pct = ((n.price - price) / price) * 100;
  const body = `${n.kind === 'vägg' ? 'Vägg' : 'Likvidationszon'} på ${n.price.toFixed(0)} (${pct > 0 ? '+' : ''}${pct.toFixed(2)} %) · ${Math.round(n.usd / 1e5) / 10}M USD`;
  ensureAudio();
  playPip();
  ui.toast('LARM · ' + body, 6000);
  notify('Likviditetsmonitor – pris nära ' + n.kind, body);
}

// Första trycket låser upp ljud (webbläsare kräver en användargest) och ber
// om notis-tillstånd, så positionslarmet hörs och når ut även i bakgrunden.
const unlockAlerts = () => { ensureAudio(); try { if (alarm.audio && alarm.audio.state === 'suspended') alarm.audio.resume(); } catch (e) { /* ignoreras */ } ensureNotify(); };
document.addEventListener('click', unlockAlerts, { once: true });
document.addEventListener('touchend', unlockAlerts, { once: true, passive: true });

// ------------------------------------------------------------------ start
(async function boot() {
  try {
    const [feedsMod, analyticsMod] = await Promise.all([
      useMock ? import('./mock.js') : import('./feeds.js'),
      import('./analytics.js'),
    ]);
    analytics = analyticsMod;
    state.tracker = analytics.createWallTracker();

    const makeFeeds = useMock ? feedsMod.createMockFeeds : feedsMod.createFeeds;
    if (typeof makeFeeds !== 'function') throw new Error('Saknar ' + (useMock ? 'createMockFeeds' : 'createFeeds') + ' i modulen');
    feeds = makeFeeds({
      symbol: 'BTC',
      timeframe: state.tf,
      onStatus: (s) => ui.setStatus(s),
    });
    if (feeds.setBucket) feeds.setBucket(state.bucket);
    if (feeds.setWhaleUsd) feeds.setWhaleUsd(250_000);

    feeds.on('status', (s) => ui.setStatus(s));

    feeds.on('candles', (list) => {
      if (!Array.isArray(list) || !list.length) {
        ui.setLoading(false);
        if (!state.candles.length) ui.setChartEmpty(true);
        return;
      }
      state.candles = list.slice();
      ui.setChartEmpty(false);
      ui.setCandles(list);
      ui.setLoading(false);
      computeEmas();
      computeProfile();
      computeMeta();
      computeMarket();
      computeLiq();
      const price = list[list.length - 1].close;
      ui.setPrice(price, state.change24h);
    });

    feeds.on('candle', (c) => {
      if (!c) return;
      const cs = state.candles;
      const last = cs[cs.length - 1];
      if (!last || c.time > last.time) {
        cs.push({ ...c });
        if (cs.length > 700) cs.shift();
        // Ny candle: räkna om tunga modeller.
        computeEmas();
        computeProfile();
        computeMeta();
        computeMarket();
        computeLiq();
        computeBrief(true);
      } else if (c.time === last.time) {
        cs[cs.length - 1] = { ...c };
        clearTimeout(candleEmaTimer);
        candleEmaTimer = setTimeout(computeEmas, 400);
      } else {
        return;
      }
      ui.updateCandle(c);
      if (state.change24h != null) ui.setPrice(c.close, state.change24h);
    });

    feeds.on('oiHistory', (list) => {
      if (!Array.isArray(list)) return;
      state.oiHistory = list;
      const srcNames = { okx: 'OKX', binanceFut: 'Binance', bybit: 'Bybit', proxy: 'volymuppskattning' };
      const srcEl = document.getElementById('oi-source');
      if (srcEl) {
        srcEl.textContent = 'Likv.-modell: ' + (srcNames[list.source] || '—');
        srcEl.title = list.source === 'proxy'
          ? 'Historik över öppna positioner går inte att nå från webbläsaren – zonerna bygger på volym, grovt estimat'
          : 'Vilken källa för öppna positioner likvidationsmodellen bygger på';
      }
      const last = list[list.length - 1];
      if (last && list.source !== 'proxy') ui.setOI(last, list);
      computeMarket();
      computeLiq();
      computeBrief(true);
    });

    feeds.on('oi', (o) => {
      if (!o) return;
      state.oi = o;
      ui.setOI(o);
    });

    feeds.on('book', (book) => {
      if (!book) return;
      // Väntar en äldre bok fortfarande på panelen räknas tiden från den
      // (övre gräns), annars från den här boken.
      if (!timing.pending) timing.bookAt = Date.now();
      timing.pending = true;
      state.lastBook = book;
      // En ny orderbok går alltid före trotteln: panelen räknas om direkt.
      state.lastBriefAt = 0;
      recomputeBook(book);
      // Uppdatera likvidationsmodellen då och då även utan ny candle.
      if (Date.now() - state.lastLiqAt > 30_000 && state.candles.length) computeLiq();
    });

    feeds.on('trade', (t) => {
      if (t && state.flow) state.flow.push(t);
      ui.pushTrade(t);
      computeBrief();
    });
    feeds.on('liq', (l) => ui.pushLiq(l));

    feeds.start();
    ui.setStatus(feeds.getStatus ? feeds.getStatus() : {});
    // Debug-handtag: gör det möjligt att läsa läget och testa larmet från konsolen.
    window.__liq = { state, ui, analytics, fireSizingAlert, timing, applyMode, switchTimeframe, grok: { open: openGrok, send: sendGrok, close: closeGrok, setKey: (k) => { grok.key = String(k || ''); refreshGrokMode(); }, ticket: () => grok.ticket, msgs: () => grok.msgs } };
  } catch (err) {
    onFeedError(err);
  }
})();

