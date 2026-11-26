import { connectionStatus } from './connection-notice.mjs';

export function setupStorageUI() {
  const dialog = document.querySelector('#storage-dialog');
  const $ = selector => dialog.querySelector(selector);
  let state;
  let job = { status: 'idle' };
  let socket;
  let connected = false;
  let pending = false;
  let disposed = true;
  let generation = 0;
  let jobVersion = 0;
  let reconnectTimer;
  let reconnectDelay = 500;

  function size(bytes) {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} ГиБ`;
    if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} МиБ`;
    return `${(bytes / 1024).toFixed(1)} КиБ`;
  }

  function notice(text, error = false) {
    $('#storage-notice').textContent = text;
    $('#storage-notice').className = error ? 'error' : '';
  }

  function render() {
    const complete = state?.storageComplete && !state?.unreadable;
    const known = state && (complete || state.runs.some(run => run.bytes != null));
    const loading = !known && (!state || ['idle', 'running'].includes(job.status));
    const busy = pending || (job.status === 'running' && job.mode !== 'live');
    $('#storage-recalculate').disabled = !connected || busy;
    $('#storage-busy').hidden = !busy && !loading;
    if (!state) return;
    const max = state.settings.maxBytes;
    const used = known ? size(state.bytes) : '—';
    $('#storage-label').textContent = `${used} / ${max ? size(max) : 'без лимита'}`;
    const scale = Math.max(max, state.bytes, 1);
    $('#storage-saved').style.width = `${state.savedBytes / scale * 100}%`;
    $('#storage-temporary').style.width = `${state.temporaryBytes / scale * 100}%`;
    $('.storage-legend').hidden = !known;
    $('#saved-size').textContent = known ? size(state.savedBytes) : '';
    $('#temporary-size').textContent = known ? size(state.temporaryBytes) : '';
    const bar = $('#storage-progress');
    bar.className = max && state.bytes > max ? 'over' : '';
    bar.setAttribute('aria-valuemax', String(max || scale));
    if (complete) bar.setAttribute('aria-valuenow', String(Math.min(state.bytes, max || scale)));
    else bar.removeAttribute('aria-valuenow');
    bar.setAttribute('aria-valuetext', known ? `${used}. Отчёты: ${size(state.savedBytes)}. Временные: ${size(state.temporaryBytes)}.` : used);
    $('#storage-files').textContent = known ? `Файлов: ${state.fileCount}` : '';
    $('#storage-incomplete').textContent = job.status === 'failed' ? `Не удалось пересчитать: ${job.error || 'ошибка сервера'}.`
      : state.unreadable ? 'Некоторые файлы недоступны. Показаны доступные данные.'
        : state.unknownRuns && !loading ? 'Показаны данные не всех запусков.' : '';
    const latest = Math.max(0, ...state.runs.map(run => new Date(run.storageMeasuredAt || 0).getTime()).filter(Number.isFinite));
    $('#storage-measured').textContent = known && latest ? `Последнее измерение: ${new Date(latest).toLocaleString('ru-RU')}` : '';
  }

  function applyState(next) {
    if (state?.token === next.token && Number.isInteger(next.revision) && next.revision < state.revision) return;
    state = next;
    render();
  }

  function applyJob(next) {
    jobVersion++;
    job = next;
    render();
  }

  async function connect() {
    if (disposed) return;
    const current = ++generation;
    try {
      const response = await fetch('/api/storage');
      if (!response.ok) throw new Error('Не удалось загрузить хранилище.');
      const data = await response.json();
      if (disposed || current !== generation) return;
      applyState(data.state);
      applyJob(data.job);
      const url = new URL('/api/updates?scope=storage', location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const client = new WebSocket(url, ['report-updates', state.token]);
      socket = client;
      client.onopen = () => {
        if (disposed || socket !== client) return;
        connected = true;
        reconnectDelay = 500;
        connectionStatus('storage', true);
        render();
      };
      client.onmessage = event => {
        if (disposed || socket !== client) return;
        try {
          const { type, data } = JSON.parse(event.data);
          if (type === 'snapshot') { applyState(data.state); applyJob(data.storage); }
          else if (type === 'state') applyState(data);
          else if (type === 'storage') applyJob(data);
          else if (type === 'error') notice(data.message, true);
        } catch (error) { notice(error.message, true); }
      };
      client.onclose = () => { if (socket === client) { socket = null; retry(); } };
      client.onerror = () => { if (socket === client) client.close(); };
    } catch { if (current === generation) retry(); }
  }

  function retry() {
    if (disposed || reconnectTimer) return;
    connected = false;
    render();
    connectionStatus('storage', false);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 10_000);
  }

  $('#storage-recalculate').addEventListener('click', async () => {
    if (!connected || pending || job.status === 'running') return;
    pending = true;
    render();
    const current = generation;
    const version = jobVersion;
    try {
      const response = await fetch('/api/storage/recalculate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Report-Token': state.token },
        body: '{}',
      });
      const data = await response.json();
      if (disposed || current !== generation) return;
      if (!response.ok) throw new Error(data.error || 'Не удалось пересчитать хранилище.');
      if (version === jobVersion) applyJob(data.job);
      notice('');
    } catch (error) { if (!disposed && current === generation) notice(error.message, true); }
    finally { if (current === generation) { pending = false; render(); } }
  });

  function disconnect() {
    connectionStatus('storage', null);
    disposed = true;
    generation++;
    connected = false;
    pending = false;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    const previous = socket;
    socket = null;
    previous?.close();
  }

  document.querySelector('#storage-open').addEventListener('click', () => {
    if (dialog.open) return;
    dialog.showModal();
    disposed = false;
    render();
    connect();
  });
  dialog.addEventListener('close', disconnect);
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const bounds = dialog.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
  });
  window.addEventListener('pagehide', disconnect);
  window.addEventListener('pageshow', event => {
    if (event.persisted && dialog.open) { disposed = false; connect(); }
  });
}
