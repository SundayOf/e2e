import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { acquireLock, inside, readHistory } from './report-history.mjs';
import { createStorageManager } from './report-storage.mjs';

async function until(condition) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'Storage task must finish');
    await setTimeout(20);
  }
}

async function fixture(t, options = {}) {
  let root;
  for (let attempt = 0; attempt < 20; attempt++) {
    root = fs.mkdtempSync(join(tmpdir(), 'report-storage-'));
    try { await (await acquireLock(root))(); break; }
    catch (error) {
      fs.rmSync(root, { recursive: true, force: true });
      if (!error.message.includes('EACCES') || attempt === 19) throw error;
    }
  }
  const id = '20261126T000000000Z-00000001';
  const directory = join(root, 'runs', id);
  const manifest = join(directory, 'run.json');
  const artifact = join(directory, 'results', 'trace.zip');
  fs.mkdirSync(join(directory, 'results'), { recursive: true });
  fs.writeFileSync(manifest, JSON.stringify({ managedBy: 'scada-playwright-html-v1', id,
    started: 1, status: 'interrupted' }));
  fs.writeFileSync(artifact, 'trace');
  const managers = [];
  const create = () => {
    const manager = createStorageManager({ root, ...options });
    managers.push(manager);
    return manager;
  };
  t.after(async () => {
    for (const manager of managers) manager.close();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    // An in-flight filesystem operation can outlive close().
    await setTimeout(30);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, id, directory, manifest, artifact, create };
}

test('Missing storage is measured once, persisted and reused after restart', async t => {
  const f = await fixture(t);
  const lstat = fs.promises.lstat;
  let reads = 0;
  t.mock.method(fs.promises, 'lstat', (...args) => {
    if (args[0] === f.artifact) reads++;
    return lstat(...args);
  });
  syncBuiltinESMExports();
  const manager = f.create();
  assert.equal(manager.history().runs[0].bytes, null);
  assert.equal(reads, 0);
  manager.request();
  await until(() => manager.state().status === 'completed');
  const stored = JSON.parse(fs.readFileSync(f.manifest, 'utf8')).storage;
  assert.equal(stored.payloadBytes, 5);
  assert.equal(reads, 1);
  manager.invalidate(`runs/${f.id}/run.json`);
  manager.request();
  manager.close();
  const restarted = f.create();
  assert.ok(restarted.history().runs[0].bytes > 5);
  restarted.request();
  await setTimeout(100);
  assert.equal(reads, 1);
  fs.writeFileSync(f.artifact, 'larger trace');
  restarted.request(true);
  await until(() => restarted.state().status === 'completed');
  assert.equal(reads, 2, 'Explicit recalculation refreshes immutable payload summaries');
  assert.equal(JSON.parse(fs.readFileSync(f.manifest, 'utf8')).storage.payloadBytes, 12);
});

test('Concurrent requests share measurement and stale manifests are never overwritten', async t => {
  const f = await fixture(t);
  const lstat = fs.promises.lstat;
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  let reads = 0;
  t.mock.method(fs.promises, 'lstat', async (...args) => {
    if (args[0] === f.artifact) { reads++; await blocked; }
    return lstat(...args);
  });
  syncBuiltinESMExports();
  const manager = f.create();
  manager.request(true);
  await until(() => reads === 1);
  for (let i = 0; i < 5; i++) assert.equal(manager.request(true).total, 1);
  const original = JSON.parse(fs.readFileSync(f.manifest, 'utf8'));
  fs.writeFileSync(f.manifest, JSON.stringify({ ...original, name: 'Updated by reporter' }));
  release();
  await until(() => manager.state().status === 'completed');
  const updated = JSON.parse(fs.readFileSync(f.manifest, 'utf8'));
  assert.equal(updated.name, 'Updated by reporter');
  assert.equal(updated.storage, undefined);
  assert.equal(manager.history().runs[0].bytes, null);
  manager.invalidate(`runs/${f.id}/run.json`);
  manager.request();
  await until(() => manager.state().status === 'completed');
  assert.ok(JSON.parse(fs.readFileSync(f.manifest, 'utf8')).storage);
  assert.equal(reads, 2);
});

test('Active runs are measured only while observed and never persisted', async t => {
  let observed = false;
  const f = await fixture(t, { observed: () => observed });
  const original = JSON.parse(fs.readFileSync(f.manifest, 'utf8'));
  fs.writeFileSync(f.manifest, JSON.stringify({ ...original, status: 'running' }));
  const manager = f.create();
  manager.request();
  assert.equal(manager.state().status, 'idle');
  observed = true;
  manager.request();
  await until(() => manager.state().status === 'completed');
  assert.ok(manager.history().temporaryBytes > 5);
  assert.equal(JSON.parse(fs.readFileSync(f.manifest, 'utf8')).storage, undefined);
  assert.equal(readHistory(f.root).runs[0].bytes, null);
  manager.invalidate(`runs/${f.id}/results/trace.zip`);
  observed = false;
  manager.request();
  assert.ok(manager.history().temporaryBytes > 5, 'Keep the last measurement when observation stops');
});

test('Live storage retains its last size through writes and refreshes without a manual job', async t => {
  const progress = [];
  const f = await fixture(t, { observed: () => true, progress: job => progress.push(job) });
  const lstat = fs.promises.lstat;
  let reads = 0;
  t.mock.method(fs.promises, 'lstat', (...args) => {
    if (args[0] === f.artifact) reads++;
    return lstat(...args);
  });
  syncBuiltinESMExports();
  const data = JSON.parse(fs.readFileSync(f.manifest, 'utf8'));
  fs.writeFileSync(f.manifest, JSON.stringify({ ...data, status: 'running' }));
  const manager = f.create();
  manager.request();
  await until(() => manager.state().status === 'completed');
  const first = manager.history().temporaryBytes;
  assert.ok(first > 5);
  fs.writeFileSync(f.artifact, Buffer.alloc(8192));
  fs.writeFileSync(f.manifest, JSON.stringify({ ...data, status: 'running', total: 2 }));
  manager.invalidate(`runs/${f.id}/results/trace.zip`);
  manager.invalidate(`runs/${f.id}/run.json`);
  assert.ok(manager.history().temporaryBytes >= first, 'Progress updates must not discard measured temporary files');
  assert.equal(manager.history().unknownRuns, 0);
  await until(() => manager.history().temporaryBytes > 8192);
  assert.equal(manager.state().mode, 'live');
  assert.equal(JSON.parse(fs.readFileSync(f.manifest, 'utf8')).storage, undefined);
  assert.equal(progress.length, 0, 'Live measurements must not broadcast job start/stop cycles');
  assert.equal(reads, 2);
  await setTimeout(1200);
  assert.equal(reads, 2, 'An unchanged active run needs no repeated disk scan');
});

test('A busy writer defers summary persistence until its lock is released', async t => {
  const f = await fixture(t);
  const release = await acquireLock(f.root);
  t.after(release);
  const manager = f.create();
  manager.request();
  await until(() => manager.state().status === 'completed');
  assert.ok(manager.history().runs[0].bytes > 5);
  assert.equal(JSON.parse(fs.readFileSync(f.manifest, 'utf8')).storage, undefined);
  await release();
  manager.invalidate('.active.json');
  await until(() => JSON.parse(fs.readFileSync(f.manifest, 'utf8')).storage);
});

for (const action of ['delete', 'close']) test(`Storage cannot write late results after ${action}`, async t => {
  const f = await fixture(t);
  const lstat = fs.promises.lstat;
  let started = false;
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  t.mock.method(fs.promises, 'lstat', async (...args) => {
    if (args[0] === f.artifact) { started = true; await blocked; }
    return lstat(...args);
  });
  syncBuiltinESMExports();
  const manager = f.create();
  manager.request();
  await until(() => started);
  if (action === 'close') manager.close();
  else { inside(f.root, f.directory); fs.rmSync(f.directory, { recursive: true }); }
  release();
  await until(() => manager.state().status === 'completed');
  if (action === 'close') assert.equal(JSON.parse(fs.readFileSync(f.manifest, 'utf8')).storage, undefined);
  else assert.equal(fs.existsSync(f.directory), false, 'Deleted reports must never be recreated by a pending scan');
});
