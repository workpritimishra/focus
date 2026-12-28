import * as T from './engine.js';
import { toRow, mergeRows, dashboard, weekStart, istDateTime } from './data.js';
import { createSync } from './sync.js';

const $ = (id) => document.getElementById(id);
const load = (k, fallback) => { try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { toast('Storage is full or blocked; data may not be kept.'); } };

const THEMES = { sage: 'Calm Sage', paper: 'Warm Paper', ink: 'Midnight Ink', rose: 'Rose', contrast: 'High Contrast' };
const DEFAULTS = {
  auto: false, wake: true, sound: true, vibrate: true, notify: false, theme: 'sage', scheme: 'system',
  categories: ['Work', 'Learning', 'Writing & Bookstagram', 'Side hustle & personal'],
  url: '', key: '', device: /Android/i.test(navigator.userAgent) ? 'Android phone' : /Windows/i.test(navigator.userAgent) ? 'Windows laptop' : 'Other',
};

let settings, config, state, meta;
function reload() {
  settings = { ...DEFAULTS, ...load('ft.settings', {}) };
  const saved = load('ft.config', {});
  config = T.defaultConfig();
  for (const k in config) Object.assign(config[k], saved[k]);
  state = load('ft.state', T.initialState());
  meta = { task: '', category: settings.categories[0], ...load('ft.meta', {}) };
}
reload();

const sync = createSync({
  storage: localStorage, fetchFn: (...a) => fetch(...a),
  getSettings: () => settings, onChange: renderSync,
});

const cfg = () => config[state.mode];
let reviewId = null;

// ---------- recording ----------
function record(session) {
  const history = load('ft.history', []);
  const old = history.find((s) => s.id === session.id);
  // A rating saved earlier must survive the later break-time update.
  const merged = old ? { ...session, rating: old.rating, notes: old.notes } : session;
  save('ft.history', [...history.filter((s) => s.id !== session.id), merged].slice(-1000));
  sync.enqueue(toRow(merged, settings.device));
}

function handle(result) {
  state = result.state;
  save('ft.state', state);
  let alert = null;
  for (const e of result.events) {
    if (e.kind === 'work-end') { record(e.session); openReview(e.session); }
    if (e.kind === 'break-end') record(e.session);
    if (e.kind === 'alert') alert = e;
  }
  if (alert) fireAlert(alert);
  if (result.events.some((e) => e.kind === 'work-end' || e.kind === 'break-end')) sync.flush();
  render();
}

const tick = () => {
  const r = T.advance(state, cfg(), meta, Date.now(), settings.auto);
  if (r.events.length) handle(r); else renderClock();
};

// ---------- alerts ----------
let audio;
function unlockAudio() {
  try { audio ??= new AudioContext(); if (audio.state === 'suspended') audio.resume(); } catch { /* no audio */ }
}
function beep() {
  if (!audio || audio.state !== 'running') return;
  [0, 0.35, 0.7].forEach((d, i) => {
    const osc = audio.createOscillator(), gain = audio.createGain(), t = audio.currentTime + d;
    osc.frequency.value = i === 2 ? 1047 : 784;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.4, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
    osc.connect(gain).connect(audio.destination);
    osc.start(t); osc.stop(t + 0.32);
  });
}
async function ring(title, body) {
  if (settings.sound) beep();
  if (settings.vibrate) navigator.vibrate?.([300, 150, 300, 150, 500]);
  if (settings.notify && globalThis.Notification?.permission === 'granted') {
    try {
      const reg = await navigator.serviceWorker.ready;
      await reg.showNotification(title, { body, tag: 'focus-phase', renotify: true, icon: 'icons/icon-192.png' });
    } catch { /* notification unavailable */ }
  }
}
function fireAlert(e) {
  const text = `${T.PHASE_NAMES[e.type]} finished`;
  $('announce').textContent = text;
  if (e.late > T.LATE_LIMIT) return toast(`${text} at ${istDateTime(e.at).slice(11, 16)} IST, while the app was away.`);
  toast(text);
  ring(text, state.phase ? `Next: ${T.PHASE_NAMES[state.phase.type]}` : 'Session complete');
}

let toastTimer;
function toast(msg) {
  $('toast').textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').textContent = ''; }, 8000);
}

// ---------- wake lock ----------
let lock = null, locking = false;
async function updateWake() {
  const want = settings.wake && T.status(state) === 'running' && document.visibilityState === 'visible';
  if (want && !lock && !locking && navigator.wakeLock) {
    locking = true;
    try {
      lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => { lock = null; });
    } catch { /* low battery or unsupported */ }
    locking = false;
  } else if (!want && lock) { const l = lock; lock = null; l.release().catch(() => {}); }
}

// ---------- rendering ----------
function renderClock() {
  const now = Date.now(), p = state.phase, st = T.status(state);
  const planned = p ? p.plannedMs : state.mode === 'stopwatch' || state.mode === 'flow' ? null : Math.round(cfg().work * 60000);
  const down = planned !== null;
  const ms = down ? planned - T.elapsed(p, now) : T.elapsed(p, now);
  const text = T.formatClock(ms, down);
  if ($('time').textContent !== text) {
    $('time').textContent = text;
    $('time').classList.toggle('long', text.length > 5);
    document.title = st === 'idle' ? 'Focus Timer' : `${text} · ${T.PHASE_NAMES[p.type]}`;
  }
  $('bar').value = down && planned ? T.elapsed(p, now) / planned : 0;
}

function render() {
  const st = T.status(state), p = state.phase;
  const single = state.mode === 'countdown' || state.mode === 'stopwatch';
  const name = p ? T.PHASE_NAMES[p.type] : '';
  $('phase').textContent = st === 'idle' ? 'Ready' : st === 'ready' ? `${name} is next`
    : st === 'paused' ? (p.onBreak ? 'On a break' : `${name} paused`) : name;
  document.body.dataset.phase = p?.type ?? 'work';
  const n = state.session?.interruptions ?? 0;
  const bits = [];
  if (!single && st !== 'idle') {
    const total = state.mode === 'custom' && cfg().rounds > 0 ? ` of ${cfg().rounds}` : '';
    bits.push(`Round ${p.type === 'work' ? state.round + 1 : state.round}${total}`);
  }
  if (n) bits.push(`${n} interruption${n > 1 ? 's' : ''}`);
  if (state.mode === 'flow' && p?.type !== 'short') bits.push(`Break = focus time ÷ ${cfg().divisor}`);
  $('info').textContent = bits.join(' · ');

  $('main').textContent = st === 'running' ? 'Pause' : st === 'paused' ? 'Resume' : st === 'ready' ? `Start ${name.toLowerCase()}` : 'Start';
  $('skip').hidden = single;
  $('skip').disabled = st === 'idle' || (p.type === 'work' && (st === 'ready' || state.mode === 'flow'));
  $('stop').disabled = $('reset').disabled = st === 'idle';
  const inWork = p?.type === 'work' && (st === 'running' || st === 'paused');
  $('during').hidden = !inWork;
  $('takebreak').disabled = Boolean(p?.onBreak);
  if (!inWork) $('reasonForm').hidden = true;

  $('mode').value = state.mode;
  $('mode').disabled = st !== 'idle';
  $('task').disabled = $('category').disabled = inWork;
  if (document.activeElement !== $('task')) $('task').value = inWork ? state.session.task : meta.task;
  $('category').value = inWork ? state.session.category : meta.category;
  renderClock();
  updateWake();
}

function renderSync() {
  const s = sync.state();
  const el = $('sync');
  el.textContent = { local: 'On this device', saved: 'Saved', pending: `Pending ${s.n}`, failed: `Failed ${s.n}` }[s.status];
  el.dataset.state = s.status;
  el.title = s.error || (s.status === 'local' ? 'Sheet sync is not set up' : 'Sync now');
  el.setAttribute('aria-label', `Sync status: ${el.textContent}. ${s.error}`);
}

function openReview(session) {
  reviewId = session.id;
  $('reviewTitle').textContent = `How focused were you? (${session.task})`;
  $('review').reset();
  $('review').hidden = false;
}

// ---------- actions ----------
const actions = {
  main() {
    unlockAudio();
    tick();
    const now = Date.now(), st = T.status(state);
    if (st === 'running') state = T.pause(state, now);
    else if (st === 'paused') state = T.resume(state, now);
    else return handle(T.start(state, cfg(), meta, now));
    handle({ state, events: [] });
  },
  skip() { tick(); if (!$('skip').disabled) handle(T.skip(state, cfg(), meta, Date.now(), settings.auto)); },
  stop() { tick(); handle(T.stop(state, cfg(), meta, Date.now(), settings.auto)); },
  reset() {
    tick();
    if (T.status(state) === 'idle') return;
    // During a break the focus block is already saved; stopping keeps its break time.
    if (state.phase.type !== 'work') return actions.stop();
    const unsaved = state.phase.startAt !== null;
    if (unsaved && !confirm('Reset and discard this focus block? It will not be saved. Use Stop to keep it.')) return;
    handle({ state: T.discard(state), events: [] });
  },
  interrupt() {
    tick();
    if ($('during').hidden) return;
    handle({ state: T.interrupt(state), events: [] });
    $('reasonForm').hidden = false;
    toast('Interruption logged');
  },
  takebreak() {
    tick();
    if ($('during').hidden) return;
    handle({ state: T.pause(state, Date.now(), true), events: [] });
  },
};
for (const id of Object.keys(actions)) $(id).addEventListener('click', actions[id]);

$('reasonForm').addEventListener('submit', (e) => {
  e.preventDefault();
  handle({ state: T.addReason(state, $('reason').value), events: [] });
  $('reason').value = ''; $('reasonForm').hidden = true;
});
$('reasonClose').addEventListener('click', () => { $('reason').value = ''; $('reasonForm').hidden = true; });

$('rating').innerHTML = [1, 2, 3, 4, 5].map((n) =>
  `<label><input type="radio" name="rating" value="${n}"><span>${n}</span></label>`).join('');
$('review').addEventListener('submit', (e) => {
  e.preventDefault();
  const history = load('ft.history', []);
  const s = history.find((x) => x.id === reviewId);
  if (s) {
    const picked = new FormData(e.target).get('rating');
    s.rating = picked ? Number(picked) : '';
    s.notes = $('notes').value.trim();
    save('ft.history', history);
    sync.enqueue(toRow(s, settings.device));
    sync.flush();
  }
  $('review').hidden = true;
  toast('Saved');
});
$('reviewSkip').addEventListener('click', () => { $('review').hidden = true; });

$('mode').addEventListener('change', (e) => { state = T.initialState(e.target.value); handle({ state, events: [] }); });
$('task').addEventListener('input', (e) => { meta.task = e.target.value; save('ft.meta', meta); });
$('category').addEventListener('change', (e) => { meta.category = e.target.value; save('ft.meta', meta); });
$('sync').addEventListener('click', async () => {
  if (!sync.configured()) return openDialog('settings');
  await sync.flush();
  const s = sync.state();
  toast(s.status === 'failed' ? `Sync failed: ${s.error}` : 'Up to date');
});

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  if (document.querySelector('dialog[open]') || e.target.closest('input, textarea, select')) return;
  if (e.code === 'Space' && e.target.closest('button')) return; // the button handles it
  const act = e.code === 'Space' ? 'main' : { s: 'skip', x: 'stop', r: 'reset', i: 'interrupt', b: 'takebreak' }[e.key.toLowerCase()];
  if (!act) return;
  e.preventDefault();
  actions[act]();
});

// ---------- settings ----------
const option = (value, label) => new Option(label, value);
function fillSelects() {
  for (const id of ['mode', 'editMode']) $(id).replaceChildren(...Object.entries(T.MODES).map(([k, m]) => option(k, m.label)));
  $('theme').replaceChildren(...Object.entries(THEMES).map(([k, v]) => option(k, v)));
  fillCategories();
}
function fillCategories() {
  const list = [...new Set([...settings.categories, meta.category].filter(Boolean))];
  $('category').replaceChildren(...list.map((c) => option(c, c)));
  $('category').value = meta.category;
}
const FIELD_LABELS = { work: 'Focus (min)', short: 'Break (min)', long: 'Long break (min)', every: 'Long break every N (0 = never)', rounds: 'Total rounds (0 = endless)', divisor: 'Break = focus ÷' };
function renderDurations() {
  const mode = $('editMode').value;
  const fields = Object.entries(config[mode]).map(([k, v]) => {
    const label = document.createElement('label');
    const input = Object.assign(document.createElement('input'), { type: 'number', value: v, inputMode: 'decimal' });
    const whole = k === 'every' || k === 'rounds';
    input.min = whole ? 0 : k === 'divisor' ? 1 : 0.1;
    input.max = 600; input.step = whole ? 1 : 'any';
    if (mode === 'reverse' && k === 'short') label.append('Free time (min)', input);
    else label.append(FIELD_LABELS[k], input);
    input.addEventListener('change', () => {
      const n = Number(input.value);
      if (input.value === '' || !input.checkValidity() || !Number.isFinite(n)) { input.value = config[mode][k]; return; }
      config[mode][k] = n;
      save('ft.config', config);
      render();
    });
    return label;
  });
  if (!fields.length) fields.push(Object.assign(document.createElement('p'), { textContent: 'Stopwatch has no durations.' }));
  $('durations').replaceChildren(...fields);
}
function applyLook() {
  const root = document.documentElement;
  root.dataset.theme = settings.theme;
  const dark = settings.scheme === 'dark' || (settings.scheme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  root.dataset.scheme = dark ? 'dark' : 'light';
  document.querySelector('meta[name=theme-color]').content = getComputedStyle(root).getPropertyValue('--bg').trim();
}
const persist = () => save('ft.settings', settings);
function fillSettings() {
  for (const k of ['auto', 'wake', 'sound', 'vibrate', 'notify']) $(k).checked = settings[k];
  if (globalThis.Notification?.permission !== 'granted') $('notify').checked = false;
  for (const k of ['theme', 'scheme', 'url', 'key', 'device']) $(k).value = settings[k];
  $('categories').value = settings.categories.join('\n');
  $('editMode').value = state.mode;
  renderDurations();
}
for (const k of ['auto', 'wake', 'sound', 'vibrate']) $(k).addEventListener('change', (e) => { settings[k] = e.target.checked; persist(); updateWake(); });
$('notify').addEventListener('change', async (e) => {
  if (e.target.checked) {
    const p = globalThis.Notification ? await Notification.requestPermission() : 'denied';
    if (p !== 'granted') { e.target.checked = false; toast('Notifications are blocked. Allow them in site settings.'); }
  }
  settings.notify = e.target.checked; persist();
});
$('test').addEventListener('click', () => { unlockAudio(); setTimeout(() => ring('Test alert', 'This is how a phase ending looks.'), 100); });
for (const k of ['theme', 'scheme']) $(k).addEventListener('change', (e) => { settings[k] = e.target.value; persist(); applyLook(); });
for (const k of ['url', 'key', 'device']) $(k).addEventListener('change', (e) => { settings[k] = e.target.value.trim(); persist(); renderSync(); });
$('categories').addEventListener('change', (e) => {
  const list = e.target.value.split('\n').map((s) => s.trim()).filter(Boolean);
  if (!list.length) { e.target.value = settings.categories.join('\n'); return; }
  settings.categories = list; persist();
  if (!list.includes(meta.category)) { meta.category = list[0]; save('ft.meta', meta); }
  fillCategories();
});
$('editMode').addEventListener('change', renderDurations);
$('connect').addEventListener('click', async () => {
  const msg = $('connectMsg');
  if (!sync.configured()) { msg.textContent = 'Enter both the URL and the secret key.'; return; }
  if (!settings.url.startsWith('https://')) { msg.textContent = 'The URL must start with https://'; return; }
  msg.textContent = 'Connecting…';
  try {
    await sync.call('ping');
    msg.textContent = (await sync.flush()) ? 'Connected. Everything is synced.' : `Connected, but sync failed: ${sync.state().error}`;
  } catch (e) { msg.textContent = `Failed: ${e.message}`; }
  renderSync();
});

// ---------- dashboard ----------
let range = 'today', rows = [];
const el = (tag, text, cls) => Object.assign(document.createElement(tag), { textContent: text ?? '', className: cls ?? '' });
const hm = (m) => (m >= 60 ? `${Math.floor(Math.round(m) / 60)}h ${Math.round(m) % 60}m` : `${Math.round(m * 10) / 10}m`);
function renderDash() {
  const d = dashboard(rows, Date.now())[range];
  const stats = el('dl', '', 'stats');
  for (const [k, v] of [['Focus time', hm(d.focus)], ['Sessions', d.sessions], ['Interruptions', d.interruptions], ['Average rating', d.rating === null ? '–' : d.rating.toFixed(1)]]) {
    const box = el('div'); box.append(el('dt', k), el('dd', String(v))); stats.append(box);
  }
  const parts = [stats];
  for (const [title, data] of [['By category', d.category], ['By method', d.method]]) {
    const table = el('table'); table.append(el('caption', title));
    const max = Math.max(1, ...Object.values(data));
    for (const [name, m] of Object.entries(data).sort((a, b) => b[1] - a[1])) {
      const tr = el('tr'), th = el('th', name), td = el('td', hm(m));
      th.scope = 'row';
      const meter = el('meter'); meter.max = max; meter.value = m; meter.setAttribute('aria-hidden', 'true');
      th.append(meter); tr.append(th, td); table.append(tr);
    }
    if (!Object.keys(data).length) table.append(el('tr', 'Nothing yet'));
    parts.push(table);
  }
  $('dashBody').replaceChildren(...parts);
  $('tabToday').setAttribute('aria-pressed', range === 'today');
  $('tabWeek').setAttribute('aria-pressed', range === 'week');
}
async function openDash() {
  const local = () => load('ft.history', []).map((s) => toRow(s, settings.device));
  const cache = load('ft.cache', null);
  const source = $('dashSource');
  const since = () => load('ft.history', []).filter((s) => s.end > cache.at).map((s) => toRow(s, settings.device));
  rows = cache && sync.configured() ? mergeRows(cache.rows, since(), sync.pending()) : local();
  source.textContent = sync.configured() ? 'Loading from your sheet…' : 'From this device only. Set up sync in Settings to combine phone and laptop.';
  renderDash();
  if (!sync.configured()) return;
  try {
    await sync.flush();
    const data = await sync.call('list', { since: weekStart(Date.now()) });
    save('ft.cache', { rows: data.rows, at: Date.now() });
    rows = mergeRows(data.rows, sync.pending());
    source.textContent = sync.pending().length ? 'From your sheet, plus sessions waiting to sync.' : 'From your sheet.';
  } catch (e) {
    source.textContent = `Could not reach the sheet (${e.message}). Showing ${cache ? `data from ${istDateTime(cache.at).slice(0, 16)} IST` : 'this device only'}.`;
  }
  renderDash();
}
$('tabToday').addEventListener('click', () => { range = 'today'; renderDash(); });
$('tabWeek').addEventListener('click', () => { range = 'week'; renderDash(); });

function openDialog(id) {
  if (id === 'settings') { fillSettings(); $('connectMsg').textContent = ''; }
  if (id === 'dash') openDash();
  $(id).showModal();
}
document.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => openDialog(b.dataset.open)));
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

// ---------- lifecycle ----------
fillSelects();
applyLook();
render();
renderSync();
tick();
sync.flush();
setInterval(tick, 250);
setInterval(() => sync.flush(), 60000);
addEventListener('online', () => sync.flush());
addEventListener('pointerdown', unlockAudio, { once: true });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { tick(); sync.flush(); }
  updateWake();
});
// Keep two open windows of the app in step.
addEventListener('storage', (e) => {
  if (!['ft.state', 'ft.settings', 'ft.config', 'ft.meta', 'ft.queue'].includes(e.key)) return;
  reload(); fillCategories(); applyLook(); render(); renderSync();
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyLook);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => toast('Offline mode could not be enabled.'));
