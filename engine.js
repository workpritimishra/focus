// Pure timer logic. No DOM, no storage. Every time value is a timestamp in ms,
// so the result is the same after minimising, locking, refreshing or reopening.
const MIN = 60000;

export const MODES = {
  countdown: { label: 'Countdown', fields: { work: 10 } },
  stopwatch: { label: 'Stopwatch', fields: {} },
  pomodoro:  { label: 'Pomodoro', fields: { work: 25, short: 5, long: 15, every: 4 } },
  reverse:   { label: 'Reverse Pomodoro', fields: { work: 5, short: 25 } },
  '52-17':   { label: '52/17', fields: { work: 52, short: 17 } },
  flow:      { label: 'Flowtime', fields: { divisor: 5 } },
  ninety:    { label: '90-minute focus', fields: { work: 90, short: 20 } },
  custom:    { label: 'Custom', fields: { work: 45, short: 10, long: 20, every: 0, rounds: 0 } },
};

export const PHASE_NAMES = { work: 'Focus', short: 'Break', long: 'Long break', free: 'Free time' };

// A work block is never auto-started if the app notices this much too late.
// Otherwise a closed laptop would log focus sessions that never happened.
export const LATE_LIMIT = 2 * MIN;

export function defaultConfig() {
  return Object.fromEntries(Object.entries(MODES).map(([k, v]) => [k, { ...v.fields }]));
}

export function initialState(mode = 'pomodoro') {
  return { mode, phase: null, round: 0, session: null };
}

const uid = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
const openEnded = (mode, type) => type === 'work' && (mode === 'stopwatch' || mode === 'flow');

function makePhase(mode, type, cfg, plannedMs) {
  if (plannedMs === undefined) {
    plannedMs = openEnded(mode, type) ? null
      : Math.round((type === 'work' ? cfg.work : type === 'long' ? cfg.long : cfg.short) * MIN);
  }
  return { type, plannedMs, startAt: null, pausedAt: null, pausedMs: 0, onBreak: false };
}

export function status(state) {
  const p = state.phase;
  if (!p) return 'idle';
  if (p.startAt === null) return 'ready';
  return p.pausedAt === null ? 'running' : 'paused';
}

export function elapsed(phase, now) {
  if (!phase || phase.startAt === null) return 0;
  const ms = Math.max(0, (phase.pausedAt ?? now) - phase.startAt - phase.pausedMs);
  return phase.plannedMs === null ? ms : Math.min(ms, phase.plannedMs);
}

export function remaining(phase, now) {
  return phase?.plannedMs == null ? null : phase.plannedMs - elapsed(phase, now);
}

function startPhase(state, at, meta) {
  const p = state.phase;
  p.startAt = at;
  if (p.type === 'work') {
    state.session = {
      id: uid(), mode: state.mode, task: meta.task || 'Untitled', category: meta.category || '',
      start: at, end: null, focusMs: 0, breakMs: 0, interruptions: 0, reasons: [],
      rating: '', notes: '', status: '',
    };
  }
}

/** Start from idle or from a waiting (ready) phase. */
export function start(state, cfg, meta, now) {
  const s = structuredClone(state);
  if (status(s) === 'running' || status(s) === 'paused') return { state: s, events: [] };
  if (!s.phase) { s.phase = makePhase(s.mode, 'work', cfg); s.round = 0; }
  startPhase(s, now, meta);
  return { state: s, events: s.phase.type === 'work' ? [{ kind: 'work-start', session: { ...s.session } }] : [] };
}

export function pause(state, now, asBreak = false) {
  const s = structuredClone(state);
  if (status(s) === 'running') {
    s.phase.pausedAt = now;
    s.phase.onBreak = asBreak && s.phase.type === 'work';
  } else if (status(s) === 'paused' && asBreak && s.phase.type === 'work' && !s.phase.onBreak) {
    s.phase.pausedMs += now - s.phase.pausedAt; // plain pause so far is not break time
    s.phase.pausedAt = now;
    s.phase.onBreak = true;
  }
  return s;
}

export function resume(state, now) {
  const s = structuredClone(state);
  if (status(s) !== 'paused') return s;
  const gap = now - s.phase.pausedAt;
  s.phase.pausedMs += gap;
  if (s.phase.onBreak && s.session) s.session.breakMs += gap;
  s.phase.pausedAt = null;
  s.phase.onBreak = false;
  return s;
}

export function interrupt(state, reason = '') {
  const s = structuredClone(state);
  if (s.phase?.type !== 'work' || !s.session || s.phase.startAt === null) return s;
  s.session.interruptions += 1;
  if (reason) s.session.reasons.push(reason);
  return s;
}

export function addReason(state, reason) {
  const s = structuredClone(state);
  if (s.session && reason.trim()) s.session.reasons.push(reason.trim());
  return s;
}

// End the current phase at time `at`, record it, and set up what follows.
// how: 'done' | 'skip' | 'stop'
function finish(s, cfg, at, how, events) {
  const p = s.phase;
  const spent = elapsed(p, at);
  if (p.onBreak && s.session) s.session.breakMs += at - p.pausedAt;

  if (p.type === 'work') {
    const full = p.plannedMs === null ? how !== 'skip' : spent >= p.plannedMs;
    Object.assign(s.session, {
      end: at, focusMs: spent,
      status: full ? 'Completed' : how === 'skip' ? 'Skipped' : 'Stopped early',
    });
    events.push({ kind: 'work-end', session: structuredClone(s.session), at, how });
  } else {
    if (s.session) {
      s.session.breakMs += spent;
      events.push({ kind: 'break-end', session: structuredClone(s.session), at, how, phase: p.type });
    }
  }

  const single = s.mode === 'countdown' || s.mode === 'stopwatch';
  if (how === 'stop') {
    // Flowtime: stopping the focus block is what earns the break.
    if (!(s.mode === 'flow' && p.type === 'work')) return reset(s);
  }
  if (p.type === 'work') {
    if (single) return reset(s);
    s.round += 1;
    let type = s.mode === 'reverse' ? 'free' : 'short';
    if (s.mode === 'custom' && cfg.rounds > 0 && s.round >= cfg.rounds) return reset(s);
    if (cfg.every > 0 && s.round % cfg.every === 0) type = 'long';
    const planned = s.mode === 'flow' ? Math.round(spent / (cfg.divisor || 5)) : undefined;
    if (planned !== undefined && planned < 1000) return reset(s);
    s.phase = makePhase(s.mode, type, cfg, planned);
  } else {
    s.session = null;
    s.phase = makePhase(s.mode, 'work', cfg);
  }
  return s;
}

function reset(s) {
  s.phase = null; s.round = 0; s.session = null;
  return s;
}

/** Complete any phases whose end time has passed. */
export function advance(state, cfg, meta, now, autoStart) {
  const s = structuredClone(state);
  const events = [];
  for (let i = 0; i < 4 && status(s) === 'running' && s.phase.plannedMs !== null; i++) {
    const p = s.phase;
    const endAt = p.startAt + p.pausedMs + p.plannedMs;
    if (now < endAt) break;
    const type = p.type;
    finish(s, cfg, endAt, 'done', events);
    events.push({ kind: 'alert', type, at: endAt, late: now - endAt });
    if (!s.phase || !autoStart) break;
    if (s.phase.type === 'work' && now - endAt > LATE_LIMIT) break;
    startPhase(s, endAt, meta);
    if (s.phase.type === 'work') events.push({ kind: 'work-start', session: { ...s.session } });
  }
  return { state: s, events };
}

function end(state, cfg, meta, now, how, autoStart) {
  const s = structuredClone(state);
  const events = [];
  if (status(s) === 'idle') return { state: s, events };
  if (status(s) === 'ready') {
    if (how === 'stop') return { state: reset(s), events };
    const wasBreak = s.phase.type !== 'work';
    if (wasBreak) { s.session = null; s.phase = makePhase(s.mode, 'work', cfg); }
    return { state: s, events };
  }
  finish(s, cfg, now, how, events);
  if (s.phase && autoStart) {
    startPhase(s, now, meta);
    if (s.phase.type === 'work') events.push({ kind: 'work-start', session: { ...s.session } });
  }
  return { state: s, events };
}

export const stop = (state, cfg, meta, now, autoStart) => end(state, cfg, meta, now, 'stop', autoStart);
export const skip = (state, cfg, meta, now, autoStart) => end(state, cfg, meta, now, 'skip', autoStart);
/** Discard the current run without recording the unfinished block. */
export const discard = (state) => reset(structuredClone(state));

export function formatClock(ms, roundUp) {
  const t = Math.max(0, (roundUp ? Math.ceil : Math.floor)(ms / 1000));
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, sec = t % 60;
  const two = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(sec)}` : `${two(m)}:${two(sec)}`;
}
