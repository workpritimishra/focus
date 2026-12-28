// Offline queue. One entry per Session ID, so a session can never be queued twice,
// and the script updates the matching row instead of adding another.
export function createSync({ storage, fetchFn, getSettings, onChange = () => {}, timeoutMs = 20000 }) {
  const KEY = 'ft.queue';
  let lastError = '';
  let busy = null;

  const read = () => { try { return JSON.parse(storage.getItem(KEY)) || {}; } catch { return {}; } };
  const write = (q) => storage.setItem(KEY, JSON.stringify(q));
  const configured = () => { const s = getSettings(); return Boolean(s.url && s.key); };
  const pending = () => Object.values(read()).map((e) => e.row);

  function state() {
    const n = Object.keys(read()).length;
    if (!configured()) return { status: 'local', n, error: '' };
    if (n && lastError) return { status: 'failed', n, error: lastError };
    return { status: n ? 'pending' : 'saved', n, error: '' };
  }

  function enqueue(row) {
    const q = read();
    const id = row['Session ID'];
    q[id] = { row, rev: (q[id]?.rev || 0) + 1 };
    write(q);
    onChange(state());
  }

  async function call(action, extra = {}) {
    const { url, key } = getSettings();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      // text/plain and no custom headers keeps this a "simple" request: no CORS preflight.
      const res = await fetchFn(url, {
        method: 'POST', redirect: 'follow', signal: ctrl.signal,
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ key, action, ...extra }),
      });
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      let data;
      try { data = await res.json(); }
      catch { throw new Error('Unexpected reply. Check the URL ends in /exec and access is "Anyone".'); }
      if (!data.ok) throw new Error(data.error || 'Script reported an error');
      return data;
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('Timed out');
      throw e;
    } finally { clearTimeout(timer); }
  }

  async function run() {
    while (configured()) {
      const batch = Object.entries(read()).slice(0, 50);
      if (!batch.length) break;
      try {
        await call('upsert', { rows: batch.map(([, e]) => e.row) });
      } catch (e) {
        lastError = e.message;
        onChange(state());
        return false;
      }
      lastError = '';
      const q = read();
      // Keep anything edited while the request was in flight.
      for (const [id, e] of batch) if (q[id]?.rev === e.rev) delete q[id];
      write(q);
      onChange(state());
    }
    return true;
  }

  function flush() {
    if (!busy) busy = run().finally(() => { busy = null; });
    return busy;
  }

  return { enqueue, flush, state, pending, call, configured };
}
