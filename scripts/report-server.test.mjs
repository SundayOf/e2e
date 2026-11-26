import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { setTimeout } from 'node:timers/promises';
import { createReportServer } from './report-server.mjs';
import { acquireLock } from './report-history.mjs';

async function fixture(t, runner) {
  const root = mkdtempSync(join(tmpdir(), 'report-api-'));
  const server = createReportServer({ root, runner });
  await new Promise(accept => server.listen(0, '127.0.0.1', accept));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise(accept => server.close(accept));
    rmSync(root, { recursive: true, force: true });
  });
  const state = await (await fetch(`${base}/api/state`)).json();
  const post = (path, data, headers = {}) => fetch(`${base}/api/${path}`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json', 'X-Report-Token': state.token, ...headers },
    body: JSON.stringify(data),
  });
  return { root, base, state, post };
}

function seed(root, n) {
  const id = `20261114T000000000Z-${n.toString(16).padStart(8, '0')}`;
  const dir = join(root, 'runs', id);
  mkdirSync(join(dir, 'html'), { recursive: true });
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ managedBy: 'scada-playwright-html-v1', id, started: n, status: 'passed', kind: 'selection' }));
  writeFileSync(join(dir, 'html', 'index.html'), '<h1>Отчёт</h1>');
  return { id, dir };
}

test('The launcher exposes role catalogs and requires authorized starts', async t => {
  const starts = [];
  const stops = [];
  const { root, base, post } = await fixture(t, {
    catalog: async options => ({ version: 'version-one', role: options.role, cases: [{ id: 'one', title: 'Проверка входа' }] }),
    state: () => ({ status: 'idle', output: '' }),
    start: async data => { starts.push(data); return { status: 'running', runId: 'example' }; },
    stop: async data => { stops.push(data); return { status: 'stopping', runId: data.runId }; },
  });
  const catalogResponse = await fetch(`${base}/api/catalog?role=admin`);
  const catalog = await catalogResponse.json();
  assert.equal(catalog.role, 'admin');
  assert.equal((await fetch(`${base}/api/catalog?role=admin`, { headers: { 'If-None-Match': catalogResponse.headers.get('etag') } })).status, 304);
  assert.equal((await (await fetch(`${base}/api/runner`)).json()).status, 'idle');
  const bootstrap = await (await fetch(`${base}/api/bootstrap`)).json();
  assert.deepEqual(bootstrap.catalogs.admin, catalog);
  assert.equal(Object.hasOwn(bootstrap, 'guide'), false);
  assert.equal((await post('run', { ids: ['one'] }, { Origin: 'http://example.com' })).status, 403);
  assert.equal(starts.length, 0);
  const data = { version: catalog.version, role: 'user', ids: ['one'] };
  assert.equal((await post('run', data)).status, 200);
  assert.deepEqual(starts, [data]);
  assert.equal((await post('stop', { runId: 'example' }, { Origin: 'http://example.com' })).status, 403);
  assert.equal((await post('stop', { runId: 'example' }, { 'X-Report-Token': 'wrong' })).status, 403);
  assert.equal(stops.length, 0);
  const release = await acquireLock(root);
  try { assert.equal((await post('stop', { runId: 'example' })).status, 200); }
  finally { await release(); }
  assert.deepEqual(stops, [{ runId: 'example' }]);
});

test('Managed raw artifacts have safe downloads, a local trace viewer and a streamed archive', async t => {
  const { root, base, post } = await fixture(t);
  const run = seed(root, 10);
  rmSync(join(run.dir, 'html'), { recursive: true });
  mkdirSync(join(run.dir, 'results', 'login'), { recursive: true });
  mkdirSync(join(run.dir, 'results', '.playwright-artifacts'), { recursive: true });
  writeFileSync(join(run.dir, 'results', 'login', 'trace.zip'), 'trace');
  writeFileSync(join(run.dir, 'results', 'login', 'error-context.md'), '<script>unsafe</script>');
  writeFileSync(join(run.dir, 'results', '.playwright-artifacts', 'frame.jpeg'), 'frame');
  const initial = await (await fetch(`${base}/api/storage`)).json();
  assert.equal(initial.state.runs[0].bytes, null);
  assert.equal((await post('storage/recalculate', {}, { 'X-Report-Token': 'wrong' })).status, 403);
  assert.equal((await post('storage/recalculate', {})).status, 202);
  let data;
  const deadline = Date.now() + 5000;
  do {
    data = (await (await fetch(`${base}/api/storage`)).json()).state;
    if (data.storageComplete) break;
    await setTimeout(20);
  } while (Date.now() < deadline);
  assert.equal(data.storageComplete, true);
  const result = data.runs.find(item => item.id === run.id);
  assert.equal(result.artifacts.length, 2);
  const trace = result.artifacts.find(file => file.name.endsWith('trace.zip'));
  const file = await fetch(`${base}${trace.url}`);
  assert.equal(file.status, 200);
  assert.equal(await file.text(), 'trace');
  assert.equal(file.headers.get('content-security-policy'), 'sandbox');
  assert.match(file.headers.get('content-disposition'), /^attachment;/);
  const viewer = await fetch(`${base}${trace.traceUrl}`);
  assert.equal(viewer.status, 200);
  assert.match(await viewer.text(), /<html/);
  const archive = await fetch(`${base}${result.artifactArchiveUrl}`);
  assert.equal(archive.status, 200);
  assert.equal(archive.headers.get('content-type'), 'application/zip');
  const { yauzl } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
  const bytes = Buffer.from(await archive.arrayBuffer());
  const zip = await new Promise((accept, reject) => yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, reader) => error ? reject(error) : accept(reader)));
  const names = [];
  await new Promise((accept, reject) => {
    zip.on('entry', entry => { names.push(entry.fileName); zip.readEntry(); });
    zip.on('error', reject);
    zip.on('end', accept);
    zip.readEntry();
  });
  assert.deepEqual(names.sort(), ['.playwright-artifacts/frame.jpeg', 'login/error-context.md', 'login/trace.zip']);
  assert.equal(existsSync(join(run.dir, 'artifacts.zip')), false);
  assert.equal((await fetch(`${base}/runs/${run.id}/artifacts/private.txt`)).status, 404);
  assert.notEqual((await fetch(`${base}/runs/${run.id}/artifacts/%2e%2e%2frun.json`)).status, 200);
  assert.notEqual((await fetch(`${base}/trace/%2e%2e%2fpackage.json`)).status, 200);
  assert.equal((await fetch(`${base}/runs/20261114T000000000Z-ffffffff/artifacts.zip`)).status, 404);
});

test('The API saves settings and requires a current cleanup preview', async t => {
  const { root, post, state } = await fixture(t);
  const old = seed(root, 1);
  seed(root, 2);
  assert.equal((await post('settings', { ...state.settings, maxRuns: 1, passedDays: 0 })).status, 200);
  assert.ok(existsSync(old.dir));
  const plan = await (await post('cleanup-preview', {})).json();
  assert.deepEqual(plan.candidates.map(run => run.id), [old.id]);
  assert.equal((await post('pin', { id: old.id, pinned: true })).status, 200);
  assert.equal((await post('cleanup', { token: plan.token })).status, 409);
  assert.ok(existsSync(old.dir));
  await post('pin', { id: old.id, pinned: false });
  const current = await (await post('cleanup-preview', {})).json();
  assert.equal((await post('cleanup', { token: current.token })).status, 200);
  assert.equal(existsSync(old.dir), false);
});

test('The API rejects foreign requests, invalid settings and changes during a run', async t => {
  const { root, post, state } = await fixture(t);
  assert.equal((await post('settings', state.settings, { Origin: 'http://example.com' })).status, 403);
  assert.equal((await post('settings', state.settings, { 'X-Report-Token': 'wrong' })).status, 403);
  assert.equal((await post('settings', { ...state.settings, maxRuns: -1 })).status, 400);
  const release = await acquireLock(root);
  try { assert.equal((await post('settings', state.settings)).status, 409); }
  finally { await release(); }
});

test('The server serves reports and downloads without exposing internal paths', async t => {
  const { root, base } = await fixture(t);
  const run = seed(root, 1);
  mkdirSync(join(run.dir, 'html', 'extra'));
  writeFileSync(join(run.dir, 'html', 'extra', 'заметка.html'), '<script>alert(1)</script>');
  assert.equal((await fetch(base)).status, 200);
  assert.equal((await fetch(`${base}/runs/${run.id}/html/index.html`)).status, 200);
  const download = await fetch(`${base}/runs/${run.id}/html/extra/${encodeURIComponent('заметка.html')}`);
  assert.match(download.headers.get('content-disposition'), /^attachment;/);
  const encoded = await fetch(`${base}/runs/${run.id}/html/%65xtra/${encodeURIComponent('заметка.html')}`);
  assert.match(encoded.headers.get('content-disposition'), /^attachment;/);
  assert.equal(encoded.headers.get('content-security-policy'), 'sandbox');
  mkdirSync(join(run.dir, 'html', 'data'));
  writeFileSync(join(run.dir, 'html', 'data', 'attachment.html'), '<script>alert(1)</script>');
  const attachment = await fetch(`${base}/runs/${run.id}/html/data/attachment.html`);
  assert.equal(attachment.headers.get('content-security-policy'), 'sandbox');
  assert.equal((await fetch(`${base}/settings.json`)).status, 404);
  assert.equal((await fetch(`${base}/runs/${run.id}/html/..%2f..%2f..%2fsettings.json`)).status, 400);
});

test('The API recovers interrupted results and serves only registered local attachments', async t => {
  const { root, base } = await fixture(t);
  const run = seed(root, 1);
  writeFileSync(join(run.dir, 'html', 'index.html'), 'Incomplete report');
  mkdirSync(join(run.dir, 'results'));
  writeFileSync(join(run.dir, 'results', 'screen.png'), 'image');
  writeFileSync(join(run.dir, 'results', 'private.txt'), 'unregistered');
  writeFileSync(join(run.dir, 'run.json'), JSON.stringify({
    managedBy: 'scada-playwright-html-v1', id: run.id, started: 1, status: 'running',
    tests: [
      { id: 'one', title: 'Готово', status: 'passed', attachments: [{ name: 'Screen', path: 'results/screen.png' }, { name: 'Outside', path: '../../settings.json' }] },
      { id: 'two', title: 'Прервано', status: 'running', attachments: [] },
      { id: 'three', title: 'Не запускалось', status: 'notRun', attachments: [] },
    ],
  }));
  const release = await acquireLock(root);
  try {
    const active = await (await fetch(`${base}/api/state`)).json();
    assert.equal(active.runs[0].status, 'running');
  } finally { await release(); }
  const recovered = await (await fetch(`${base}/api/state`)).json();
  const result = recovered.runs[0];
  assert.equal(result.status, 'interrupted');
  assert.equal(result.reportUrl, null);
  assert.deepEqual(result.tests.map(test => test.status), ['passed', 'interrupted', 'notRun']);
  assert.equal(result.tests[0].attachments.length, 1);
  const download = await fetch(`${base}${result.tests[0].attachments[0].url}`);
  assert.equal(download.status, 200);
  assert.equal(await download.text(), 'image');
  assert.equal(download.headers.get('content-security-policy'), 'sandbox');
  assert.match(download.headers.get('content-disposition'), /^attachment;/);
  assert.equal((await fetch(`${base}/runs/${run.id}/results/private.txt`)).status, 404);
  assert.equal((await fetch(`${base}/runs/${run.id}/attachments/0/1`)).status, 404);
  assert.equal((await fetch(`${base}/runs/${run.id}/attachments/999/0`)).status, 404);
});
