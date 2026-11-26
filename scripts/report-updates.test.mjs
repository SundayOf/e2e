import assert from 'node:assert/strict';
import fs, { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { attachReportUpdates } from './report-updates.mjs';
import { createReportServer } from './report-server.mjs';
import { acquireLock } from './report-history.mjs';

async function until(condition) {
  const limit = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() >= limit) throw Error('Update did not arrive');
    await setTimeout(20);
  }
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'report-updates-'));
  const server = createServer((_request, response) => response.end());
  let current = { status: 'idle', output: '', revision: 0 };
  let state = { runs: [], token: 'test-token' };
  let reads = 0;
  let listener;
  let nextRead;
  const docs = { catalogs: { user: { version: 'one' }, admin: { version: 'two' } } };
  const updates = attachReportUpdates(server, { root, token: state.token, runner: {
    state: () => current, subscribe: callback => { listener = callback; return () => { listener = null; }; },
  }, readState: async () => { reads++; const snapshot = state; const wait = nextRead; nextRead = null; if (wait) await wait; return snapshot; }, documentation: async () => docs });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    assert.equal(listener, null, 'Runner listener must be released');
    rmSync(root, { recursive: true, force: true });
  });
  function connect({ origin = base, token = 'test-token', scope = '' } = {}) {
    const socket = new WebSocket(`${base.replace('http:', 'ws:')}/api/updates?user=one&admin=two&scope=${scope}`, ['report-updates', token], { origin });
    const messages = [];
    socket.on('message', data => messages.push(JSON.parse(data)));
    return { socket, messages };
  }
  return { root, connect, updates, snapshot: () => updates.state(), reads: () => reads, updateRunner(value) { current = value; listener(); },
    pauseNextRead() { let release; nextRead = new Promise(resolve => { release = resolve; }); return () => release(); },
    updateState(value) { state = { ...state, ...value }; } };
}

test('New connections reuse the cached history until files change', async t => {
  const f = await fixture(t);
  await f.snapshot();
  assert.equal(f.reads(), 1);
  const first = f.connect();
  await until(() => first.messages.some(m => m.type === 'snapshot'));
  const second = f.connect();
  await until(() => second.messages.some(m => m.type === 'snapshot'));
  assert.equal(f.reads(), 1, 'Opening another tab must not rescan report files');
  const directory = join(f.root, 'runs', 'example');
  mkdirSync(directory, { recursive: true });
  f.updateState({ runs: [{ id: 'example', status: 'passed' }] });
  writeFileSync(join(directory, 'run.json'), 'changed');
  await until(() => first.messages.some(m => m.type === 'state'));
  const third = f.connect();
  await until(() => third.messages.some(m => m.type === 'snapshot'));
  assert.equal(third.messages.find(m => m.type === 'snapshot').data.state.runs[0].id, 'example');
  assert.equal(f.reads(), 2, 'A changed history is read once for all clients');
  first.socket.terminate();
  second.socket.terminate();
  third.socket.terminate();
});

test('A filesystem change during a pending read schedules a fresh snapshot without another event', async t => {
  const f = await fixture(t);
  const client = f.connect();
  await until(() => client.messages.some(m => m.type === 'snapshot'));
  const initialReads = f.reads();
  const release = f.pauseNextRead();
  const directory = join(f.root, 'runs', 'example');
  mkdirSync(directory, { recursive: true });
  f.updateState({ runs: [{ id: 'old', status: 'passed' }] });
  writeFileSync(join(directory, 'run.json'), 'first');
  await until(() => f.reads() > initialReads);
  f.updateState({ runs: [{ id: 'latest', status: 'passed' }] });
  writeFileSync(join(directory, 'run.json'), 'second');
  await setTimeout(650);
  release();
  await until(() => client.messages.some(m => m.type === 'state' && m.data.runs[0]?.id === 'latest'));
  assert.equal(client.messages.some(m => m.type === 'state' && m.data.runs[0]?.id === 'old'), false);
  client.socket.terminate();
});

test('WebSocket is quiet when idle and batches runner and filesystem changes for all clients', async t => {
  const f = await fixture(t);
  const first = f.connect();
  const second = f.connect();
  await until(() => first.messages.some(m => m.type === 'snapshot') && second.messages.some(m => m.type === 'snapshot'));
  assert.equal(first.messages.some(m => m.type === 'documentation'), false, 'Matching catalog versions need no retransmission');
  const idleReads = f.reads();
  const idleMessages = first.messages.length;
  await setTimeout(250);
  assert.equal(f.reads(), idleReads);
  assert.equal(first.messages.length, idleMessages);
  for (let revision = 1; revision <= 50; revision++) f.updateRunner({ status: 'running', output: `Line ${revision}`, revision });
  await until(() => first.messages.some(m => m.type === 'runner') && second.messages.some(m => m.type === 'runner'));
  const progress = first.messages.filter(m => m.type === 'runner');
  assert.equal(progress.length, 1);
  assert.equal(progress[0].data.revision, 50);
  const directory = join(f.root, 'runs', 'example');
  mkdirSync(directory, { recursive: true });
  f.updateState({ runs: [{ id: 'example', status: 'passed' }] });
  for (let i = 0; i < 10; i++) writeFileSync(join(directory, 'run.json'), String(i));
  await until(() => first.messages.some(m => m.type === 'state') && second.messages.some(m => m.type === 'state'));
  assert.equal(first.messages.find(m => m.type === 'state').data.runs[0].status, 'passed');
  assert.equal(f.reads(), idleReads + 1, 'Clients share one history read');
  first.socket.terminate();
  second.socket.terminate();
});

test('WebSocket refuses foreign origins, stale tokens and commands from clients', async t => {
  const f = await fixture(t);
  for (const options of [{ origin: 'http://example.com' }, { token: 'stale-token' }]) {
    const { socket } = f.connect(options);
    const error = await new Promise(resolve => socket.once('error', resolve));
    assert.match(error.message, /403/);
    socket.terminate();
  }
  const client = f.connect();
  await once(client.socket, 'open');
  client.socket.send('start');
  const [code] = await once(client.socket, 'close');
  assert.equal(code, 1008);
});

test('Storage subscriptions receive progress without loading documentation', async t => {
  const f = await fixture(t);
  const main = f.connect();
  const storage = f.connect({ scope: 'storage' });
  await until(() => storage.messages.some(m => m.type === 'snapshot') && main.messages.some(m => m.type === 'snapshot'));
  assert.equal(f.updates.storageWatching(), true);
  f.updates.documentationChanged({ catalogs: { user: { version: 'changed' } } });
  f.updates.storageChanged({ status: 'running', completed: 1, total: 2 });
  await until(() => storage.messages.some(m => m.type === 'storage') && main.messages.some(m => m.type === 'documentation'));
  assert.equal(storage.messages.some(m => m.type === 'documentation'), false);
  assert.equal(main.messages.some(m => m.type === 'storage'), false);
  f.updateRunner({ status: 'running', revision: 1 });
  await until(() => main.messages.some(m => m.type === 'runner'));
  assert.equal(storage.messages.some(m => m.type === 'runner'), false);
  storage.socket.terminate();
  await until(() => !f.updates.storageWatching());
  main.socket.terminate();
});

test('Bootstrap reuses preloaded history without rescanning report files', async t => {
  const root = mkdtempSync(join(tmpdir(), 'report-bootstrap-cache-'));
  const id = '20261125T000000000Z-00000001';
  const directory = join(root, 'runs', id);
  const artifact = join(directory, 'results', 'trace.zip');
  mkdirSync(join(directory, 'results'), { recursive: true });
  writeFileSync(join(directory, 'run.json'), JSON.stringify({ managedBy: 'scada-playwright-html-v1', id, started: 1, status: 'interrupted' }));
  writeFileSync(artifact, 'trace');
  const lstat = fs.promises.lstat;
  let reads = 0;
  t.mock.method(fs.promises, 'lstat', (...args) => { if (args[0] === artifact) reads++; return lstat(...args); });
  syncBuiltinESMExports();
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });
  server = createReportServer({ root, runner: {
    catalog: async ({ role }) => ({ role, version: role, cases: [] }), state: () => ({ status: 'idle' }),
  } });
  await server.ready;
  assert.equal(reads, 0, 'Startup reads manifests without measuring artifacts');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (let i = 0; i < 3; i++) {
    const response = await fetch(`${base}/api/bootstrap`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).state.runs[0].bytes, null);
    assert.equal(reads, 0, 'Bootstrap must not wait for artifact measurement');
  }
  await until(() => JSON.parse(readFileSync(join(directory, 'run.json'), 'utf8')).storage);
  assert.equal(reads, 1, 'Legacy artifacts are measured once in the background');
  const ready = await (await fetch(`${base}/api/bootstrap`)).json();
  assert.equal(ready.state.runs[0].artifacts.length, 1);
  assert.ok(ready.state.runs[0].bytes > 0);
  await setTimeout(1300);
  assert.equal(reads, 1, 'Saving the summary must not cause another artifact measurement');
});

test('Slow catalog discovery never blocks bootstrap or live history and arrives through WebSocket', async t => {
  let root;
  // Windows reserves some ports used by the existing history mutex.
  for (let attempt = 0; attempt < 20; attempt++) {
    root = mkdtempSync(join(tmpdir(), 'report-preload-'));
    try { await (await acquireLock(root))(); break; }
    catch (error) {
      rmSync(root, { recursive: true, force: true });
      if (!/EACCES|EADDRINUSE/.test(error.message) || attempt === 19) throw error;
    }
  }
  const runFile = join(root, 'runs', '20261125T000000000Z-00000001', 'run.json');
  mkdirSync(join(root, 'runs', '20261125T000000000Z-00000001'), { recursive: true });
  writeFileSync(runFile, JSON.stringify({ managedBy: 'scada-playwright-html-v1', id: '20261125T000000000Z-00000001', started: 1, status: 'running' }));
  const calls = [];
  let finishPreload;
  const preload = new Promise(resolve => { finishPreload = resolve; });
  const server = createReportServer({ root, runner: {
    catalog: async ({ role }) => { calls.push(role); await preload; return { version: role, role, cases: [] }; },
    state: () => ({ status: 'idle', output: '' }),
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let completed = 0;
  const requests = Array.from({ length: 3 }, () => fetch(`${base}/api/bootstrap`).then(response => {
    completed++;
    return response.json();
  }));
  let client;
  const messages = [];
  try {
    await until(() => completed === 3);
    const data = await Promise.all(requests);
    for (const item of data) {
      assert.deepEqual(item.catalogs, {}, 'Pending discovery exposes no partial catalogs');
      assert.equal(item.state.runs[0].status, 'interrupted');
    }
    client = new WebSocket(`${base.replace('http:', 'ws:')}/api/updates`,
      ['report-updates', data[0].state.token], { origin: base });
    client.on('message', value => messages.push(JSON.parse(value)));
    await until(() => messages.some(message => message.type === 'snapshot'));
    assert.equal(messages.some(message => message.type === 'documentation'), false);
    assert.deepEqual(calls.sort(), ['admin', 'user']);
  } finally { finishPreload(); }
  await server.ready;
  await until(() => messages.some(message => message.type === 'documentation'));
  assert.equal(messages.find(message => message.type === 'documentation').data.catalogs.user.version, 'user');
  client.terminate();
  assert.equal(JSON.parse(readFileSync(runFile, 'utf8')).status, 'interrupted', 'History is prepared before the first request');
  for (let i = 0; i < 2; i++) {
    const data = await (await fetch(`${base}/api/bootstrap`)).json();
    assert.equal(data.catalogs.user.version, 'user');
    assert.equal(data.catalogs.admin.version, 'admin');
    assert.equal(Object.hasOwn(data, 'guide'), false);
    assert.equal(data.runner.status, 'idle');
  }
  assert.equal(calls.length, 2);
});

test('Failed catalog discovery leaves history available and can be retried without restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'report-preload-error-'));
  let failed = true;
  const server = createReportServer({ root, runner: {
    catalog: async ({ role }) => { if (failed) throw Error('Catalog invalid'); return { role, version: role, cases: [] }; },
    state: () => ({ status: 'idle', output: '' }),
  } });
  await assert.rejects(server.ready, /Catalog invalid/);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(`${base}/api/bootstrap`);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.catalogs, {});
  assert.equal(data.catalogError, 'Catalog invalid');
  assert.ok(data.state.token);
  const messages = [];
  const client = new WebSocket(`${base.replace('http:', 'ws:')}/api/updates`,
    ['report-updates', data.state.token], { origin: base });
  client.on('message', value => messages.push(JSON.parse(value)));
  await until(() => messages.some(message => message.type === 'snapshot') && messages.some(message => message.type === 'documentation-error'));
  assert.equal(messages.find(message => message.type === 'documentation-error').data.message, 'Catalog invalid',
    'A client connected after the failure must still receive the catalog error');
  failed = false;
  assert.equal((await fetch(`${base}/api/catalog?role=user`)).status, 200);
  await until(() => messages.some(message => message.type === 'documentation'));
  client.terminate();
  const recovered = await (await fetch(`${base}/api/bootstrap`)).json();
  assert.equal(recovered.catalogError, undefined);
  assert.equal(recovered.catalogs.admin.version, 'admin');
});

test('Editing test sources refreshes both preloaded catalogs and pushes the new documentation', async t => {
  const root = mkdtempSync(join(tmpdir(), 'report-sources-'));
  const project = join(root, 'project');
  mkdirSync(join(project, 'tests'), { recursive: true });
  mkdirSync(join(project, 'docs'));
  const source = join(project, 'tests', 'one.spec.ts');
  writeFileSync(source, 'first');
  let calls = 0;
  const server = createReportServer({ root: join(root, 'history'), runner: {
    projectRoot: project,
    catalog: async ({ role }) => { calls++; return { role, version: `${role}-${readFileSync(source, 'utf8')}`, cases: [] }; },
    state: () => ({ status: 'idle', output: '' }),
  } });
  await server.ready;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const bootstrap = await (await fetch(`${base}/api/bootstrap`)).json();
  const client = new WebSocket(`${base.replace('http:', 'ws:')}/api/updates?user=user-first&admin=admin-first`,
    ['report-updates', bootstrap.state.token], { origin: base });
  const messages = [];
  client.on('message', value => messages.push(JSON.parse(value)));
  await until(() => messages.some(m => m.type === 'snapshot'));
  writeFileSync(source, 'second');
  await until(() => messages.some(m => m.type === 'documentation'));
  const data = messages.find(m => m.type === 'documentation').data;
  assert.equal(data.catalogs.user.version, 'user-second');
  assert.equal(data.catalogs.admin.version, 'admin-second');
  assert.equal(calls, 4);
  client.terminate();
});

test('A killed external run becomes interrupted without a final filesystem notification', async t => {
  const root = mkdtempSync(join(tmpdir(), 'report-killed-run-'));
  const id = '20261124T000000000Z-00000001';
  const source = `
    import { acquireLock } from ${JSON.stringify(pathToFileURL(resolve('scripts/report-history.mjs')).href)};
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const root = process.argv[1];
    await acquireLock(root);
    const dir = join(root, 'runs', '${id}');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'run.json'), JSON.stringify({ managedBy: 'scada-playwright-html-v1', id: '${id}',
      started: Date.now(), status: 'running', total: 2, kind: 'selection', tests: [
        { id: 'one', title: 'Completed', status: 'passed', attachments: [] },
        { id: 'two', title: 'Interrupted', status: 'running', attachments: [] }
      ] }));
    console.log('ready');
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source, root], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  let server;
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const stopped = once(child, 'close'); child.kill('SIGKILL'); await stopped; }
    if (server) await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  await until(() => output.includes('ready'));
  server = createReportServer({ root, runner: {
    catalog: async ({ role }) => ({ role, version: role, cases: [] }), state: () => ({ status: 'idle', output: '' }),
  } });
  await server.ready;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const bootstrap = await (await fetch(`${base}/api/bootstrap`)).json();
  assert.equal(bootstrap.state.runs[0].status, 'running');
  const socket = new WebSocket(`${base.replace('http:', 'ws:')}/api/updates?user=user&admin=admin`,
    ['report-updates', bootstrap.state.token], { origin: base });
  const messages = [];
  socket.on('message', data => messages.push(JSON.parse(data)));
  await until(() => messages.some(m => m.type === 'snapshot'));
  // Let initial file notifications settle before killing a process that writes nothing else.
  await setTimeout(600);
  const stopped = once(child, 'close');
  child.kill('SIGKILL');
  await stopped;
  await until(() => messages.some(m => m.type === 'state' && m.data.runs[0].status === 'interrupted'));
  const run = messages.find(m => m.type === 'state' && m.data.runs[0].status === 'interrupted').data.runs[0];
  assert.deepEqual(run.tests.map(test => test.status), ['passed', 'interrupted']);
  socket.terminate();
});
