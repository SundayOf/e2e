import { watch } from 'node:fs';
import { WebSocket, WebSocketServer } from 'ws';

export function attachReportUpdates(server, { root, runner, token, readState, documentation, storage, historyChanged, storageSubscribed }) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false,
    handleProtocols: () => 'report-updates' });
  let closed = false;
  let dirty = true;
  let state;
  let reading;
  let generation = 0;
  let historyTimer;
  let recoveryTimer;
  let runnerTimer;
  let lastState;
  let lastRunner;
  let stateRevision = 0;
  let stateContent;

  function send(socket, message) {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 2 * 1024 ** 2) { socket.terminate(); return; }
    socket.send(message, error => { if (error) socket.terminate(); });
  }
  function broadcast(type, data) {
    const message = JSON.stringify({ type, data });
    for (const socket of sockets.clients) {
      if (socket.scope === 'storage' && ['documentation', 'documentation-error', 'runner'].includes(type)) continue;
      if (type === 'storage' && socket.scope !== 'storage') continue;
      send(socket, message);
    }
  }
  function reportError(error) { broadcast('error', { message: error.message }); }

  function scheduleRecovery(snapshot) {
    clearTimeout(recoveryTimer);
    // A killed CLI process may leave no further filesystem event.
    if (!closed && sockets.clients.size && snapshot.runs.some(run => run.status === 'running')) {
      recoveryTimer = setTimeout(invalidateHistory, 2000);
      recoveryTimer.unref();
    }
  }

  async function getState(force = false) {
    if (reading) return reading;
    if (!force && !dirty && state) return state;
    reading = (async () => {
      const version = generation;
      const next = await readState();
      const content = JSON.stringify(next);
      if (content !== stateContent) { stateContent = content; stateRevision++; }
      state = { ...next, revision: stateRevision };
      dirty = version !== generation;
      scheduleRecovery(next);
      return state;
    })();
    try { return await reading; }
    finally { reading = null; if (dirty && !closed) invalidateHistory(); }
  }

  function invalidateHistory() {
    dirty = true;
    generation++;
    if (closed || historyTimer || !sockets.clients.size) return;
    historyTimer = setTimeout(async () => {
      historyTimer = null;
      try {
        const next = await getState();
        if (dirty) return;
        const serialized = JSON.stringify(next);
        if (serialized !== lastState) { lastState = serialized; broadcast('state', next); }
      } catch (error) { reportError(error); }
    }, 500);
    historyTimer.unref();
  }

  const watcher = watch(root, { recursive: true }, (_event, filename) => {
    const name = String(filename || '').replaceAll('\\', '/');
    if (!name || name.startsWith('runs/') || ['settings.json', '.active.json'].includes(name)) {
      historyChanged?.(name);
      invalidateHistory();
    }
  });
  watcher.on('error', reportError);
  const unsubscribe = runner.subscribe?.(() => {
    if (closed || runnerTimer || !sockets.clients.size) return;
    runnerTimer = setTimeout(() => {
      runnerTimer = null;
      const next = runner.state();
      const serialized = JSON.stringify(next);
      if (serialized !== lastRunner) { lastRunner = serialized; broadcast('runner', next); }
      if (!['starting', 'running', 'stopping'].includes(next.status)) invalidateHistory();
    }, 100);
    runnerTimer.unref();
  });

  server.on('upgrade', (request, socket, head) => {
    socket.on('error', () => socket.destroy());
    try {
      const host = request.headers.host;
      const url = new URL(request.url, `http://${host}`);
      const protocols = String(request.headers['sec-websocket-protocol'] || '').split(',').map(value => value.trim());
      if (closed || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.pathname !== '/api/updates'
        || request.headers.origin !== `http://${host}` || protocols.length !== 2
        || protocols[0] !== 'report-updates' || protocols[1] !== token) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      sockets.handleUpgrade(request, socket, head, client => sockets.emit('connection', client, request));
    } catch { socket.destroy(); }
  });
  sockets.on('connection', (socket, request) => {
    const query = new URL(request.url, 'http://localhost').searchParams;
    socket.scope = query.get('scope');
    if (socket.scope === 'storage') storageSubscribed?.();
    socket.alive = true;
    socket.on('pong', () => { socket.alive = true; });
    socket.on('error', () => socket.terminate());
    socket.on('message', () => socket.close(1008, 'Read-only connection'));
    (async () => {
      const docs = socket.scope === 'storage' ? null : await documentation();
      const snapshot = await getState();
      scheduleRecovery(snapshot);
      send(socket, JSON.stringify({ type: 'snapshot', data: { state: snapshot, runner: runner.state(), ...(storage ? { storage: storage() } : {}) } }));
      if (docs?.catalogError) {
        send(socket, JSON.stringify({ type: 'documentation-error', data: { message: docs.catalogError } }));
      } else if (docs && ['user', 'admin'].some(role => query.get(role) !== docs.catalogs[role].version)) {
        send(socket, JSON.stringify({ type: 'documentation', data: docs }));
      }
    })().catch(error => { send(socket, JSON.stringify({ type: 'error', data: { message: error.message } })); socket.close(1011); });
  });
  const heartbeat = setInterval(() => {
    for (const socket of sockets.clients) {
      if (!socket.alive) { socket.terminate(); continue; }
      socket.alive = false;
      socket.ping();
    }
  }, 30_000);
  heartbeat.unref();

  const close = server.close.bind(server);
  server.close = (...args) => {
    if (!closed) {
      closed = true;
      watcher.close();
      unsubscribe?.();
      clearTimeout(historyTimer);
      clearTimeout(recoveryTimer);
      clearTimeout(runnerTimer);
      clearInterval(heartbeat);
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
    }
    return close(...args);
  };
  return { state: getState, invalidateHistory, error: reportError, documentationChanged: data => broadcast('documentation', data),
    documentationError: error => broadcast('documentation-error', { message: error.message }),
    storageChanged: data => broadcast('storage', data),
    storageWatching: () => [...sockets.clients].some(socket => socket.scope === 'storage' && socket.readyState === WebSocket.OPEN) };
}
