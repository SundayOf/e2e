import { acquireLock, measureRunStorage, readHistory, saveRunStorage } from './report-history.mjs';

export function createStorageManager({ root, changed, progress, observed = () => false }) {
  const measurements = new Map();
  const pendingWrites = new Map();
  const attempted = new Set();
  const dirty = new Set();
  const lastActiveRead = new Map();
  let queue = new Set();
  let visited = new Set();
  let currentId;
  let running = false;
  let closed = false;
  let timer;
  let persistBlockedUntil = 0;
  let lastLiveError = null;
  let job = { status: 'idle', mode: 'missing', completed: 0, total: 0 };

  const state = () => ({ ...job });
  const notify = () => {
    if (job.mode === 'live') {
      const error = job.status === 'failed' ? job.error : null;
      if (job.status === 'running' || error === lastLiveError) return;
      lastLiveError = error;
    } else lastLiveError = null;
    progress?.(state());
  };
  const history = () => readHistory(root, measurements);

  async function persist() {
    if (closed || !pendingWrites.size || Date.now() < persistBlockedUntil) return;
    let release;
    try { release = await acquireLock(root); }
    catch { persistBlockedUntil = Date.now() + 1000; return; }
    try {
      for (const [id, measured] of pendingWrites) {
        if (saveRunStorage(root, measured)) measurements.delete(id);
        pendingWrites.delete(id);
      }
    } finally { await release(); }
  }

  async function drain() {
    try {
      while (queue.size && !closed) {
        const id = queue.values().next().value;
        queue.delete(id);
        currentId = id;
        dirty.delete(id);
        visited.add(id);
        attempted.add(id);
        lastActiveRead.set(id, Date.now());
        job.currentId = id;
        notify();
        try {
          const measured = await measureRunStorage(root, id);
          if (closed) break;
          measurements.set(id, measured);
          if (measured.status !== 'running') {
            pendingWrites.set(id, measured);
            await persist();
          }
        } catch (error) {
          if (error.statusCode !== 404) job.error = error.message;
        }
        job.completed++;
        currentId = undefined;
        changed?.();
        notify();
      }
    } finally {
      running = false;
      delete job.currentId;
      job.status = job.error ? 'failed' : 'completed';
      job.ended = Date.now();
      if (!closed) { changed?.(); notify(); schedule(); }
    }
  }

  function request(full = false) {
    if (closed) return state();
    const snapshot = history();
    const ids = new Set(snapshot.runs.map(run => run.id));
    for (const cache of [measurements, pendingWrites, attempted, dirty, lastActiveRead]) {
      for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
    }
    const now = Date.now();
    const selected = snapshot.runs.filter(run => full || (run.status === 'running'
      ? observed() && (run.bytes === null || dirty.has(run.id)) && now - (lastActiveRead.get(run.id) || 0) >= 1000
      : run.bytes === null && !attempted.has(run.id)));
    if (!running) {
      if (!selected.length && !full) return state();
      queue = new Set();
      visited = new Set();
      job = { status: 'running', mode: full ? 'full' : selected.every(run => run.status === 'running') ? 'live' : 'missing', completed: 0, total: 0, started: now };
    } else if (full) job.mode = 'full';
    for (const run of selected) {
      if (!queue.has(run.id) && !visited.has(run.id) && run.id !== currentId) {
        queue.add(run.id);
        job.total++;
      }
    }
    notify();
    if (!running) { running = true; setImmediate(() => { if (!closed) void drain(); }); }
    return state();
  }

  function schedule() {
    if (closed || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      try { request(); }
      catch (error) { job = { ...job, status: 'failed', error: error.message }; notify(); }
      void persist().catch(error => { job = { ...job, status: 'failed', error: error.message }; notify(); });
    }, 1000);
    timer.unref();
  }

  function invalidate(filename) {
    const id = filename.match(/^runs\/(\d{8}T\d{9}Z-[a-f0-9]{8})(?:\/|$)/)?.[1];
    if (id) {
      dirty.add(id);
      if (filename.endsWith('/run.json')) attempted.delete(id);
    }
    if (filename === '.active.json') persistBlockedUntil = 0;
    schedule();
  }

  return { state, history, request, schedule, invalidate,
    close() { closed = true; clearTimeout(timer); queue.clear(); pendingWrites.clear(); measurements.clear(); } };
}
