// Session rows, India-time dates and dashboard maths. Pure functions.
import { MODES } from './engine.js';

const IST = 330 * 60000; // Asia/Kolkata is UTC+5:30 all year
const iso = (ms) => new Date(ms + IST).toISOString();
export const istDate = (ms) => iso(ms).slice(0, 10);
export const istDateTime = (ms) => iso(ms).slice(0, 19).replace('T', ' ');
export function weekStart(ms) { // Monday
  const day = (new Date(ms + IST).getUTCDay() + 6) % 7;
  return istDate(ms - day * 86400000);
}
const mins = (ms) => Math.round(ms / 6000) / 10;

export function toRow(s, device) {
  return {
    'Session ID': s.id,
    'Date': istDate(s.start),
    'Method': MODES[s.mode]?.label ?? s.mode,
    'Task': s.task,
    'Category': s.category,
    'Start': istDateTime(s.start),
    'End': s.end ? istDateTime(s.end) : '',
    'Focus Minutes': mins(s.focusMs),
    'Break Minutes': mins(s.breakMs),
    'Interruptions': s.interruptions,
    'Interruption Reasons': s.reasons.join('; '),
    'Focus Rating': s.rating,
    'Notes': s.notes,
    'Status': s.status,
    'Device': device,
  };
}

/** Later rows win, matched on Session ID. */
export function mergeRows(...lists) {
  const map = new Map();
  for (const list of lists) for (const r of list) map.set(r['Session ID'], r);
  return [...map.values()];
}

export function summarise(rows) {
  const out = { focus: 0, sessions: rows.length, interruptions: 0, rating: null, category: {}, method: {} };
  const ratings = [];
  for (const r of rows) {
    const f = Number(r['Focus Minutes']) || 0;
    out.focus += f;
    out.interruptions += Number(r['Interruptions']) || 0;
    if (r['Focus Rating'] !== '' && r['Focus Rating'] != null) ratings.push(Number(r['Focus Rating']));
    for (const [key, col] of [['category', 'Category'], ['method', 'Method']]) {
      const name = r[col] || 'None';
      out[key][name] = (out[key][name] || 0) + f;
    }
  }
  if (ratings.length) out.rating = ratings.reduce((a, b) => a + b, 0) / ratings.length;
  return out;
}

export function dashboard(rows, now) {
  const today = istDate(now), monday = weekStart(now);
  return {
    today: summarise(rows.filter((r) => r['Date'] === today)),
    week: summarise(rows.filter((r) => r['Date'] >= monday && r['Date'] <= today)),
  };
}
