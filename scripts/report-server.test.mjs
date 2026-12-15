import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { get } from 'node:http';
import { setTimeout } from 'node:timers/promises';
import { createReportServer } from './report-server.mjs';
import { acquireLock } from './report-history.mjs';
import { readTraceBundle } from './report-ui/diagnostics-bundle.mjs';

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

test('Imported HTML reports serve attachments on a separate origin and reject unsafe ZIPs', async t => {
  const { base, state } = await fixture(t);
  const { yazl } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
  async function archive(prefix = '', unsafe = false) {
    const zip = new yazl.ZipFile();
    zip.addBuffer(Buffer.from('<template id="playwrightReportBase64"></template>'), `${prefix}index.html`);
    zip.addBuffer(Buffer.from('attachment'), `${prefix}data/file.txt`, unsafe ? { mode: 0o120777 } : {});
    const chunks = [];
    const done = new Promise(resolve => { zip.outputStream.on('data', chunk => chunks.push(chunk)); zip.outputStream.on('end', resolve); });
    zip.end(); await done;
    return Buffer.concat(chunks);
  }
  const upload = (body, headers = {}) => fetch(`${base}/api/diagnostics/report`, {
    method: 'POST', headers: { Origin: base, 'X-Report-Token': state.token, 'Content-Type': 'application/zip', ...headers }, body,
  });
  const body = await archive();
  assert.equal((await upload(body, { 'X-Report-Token': 'wrong' })).status, 403);
  assert.equal((await upload(body, { Origin: 'http://example.com' })).status, 403);
  for (const prefix of ['', 'report/']) {
    const zip = await archive(prefix);
    assert.deepEqual(await readTraceBundle(new Blob([zip])), { report: true });
    const imported = await upload(zip);
    assert.equal(imported.status, 200);
    const { url } = await imported.json();
    assert.notEqual(new URL(url).origin, base);
    const html = await fetch(url);
    assert.equal(html.status, 200);
    assert.match(html.headers.get('content-security-policy'), /connect-src 'self'/);
    assert.match(await html.text(), /playwrightReportBase64/);
    assert.equal(await (await fetch(new URL('data/file.txt', url))).text(), 'attachment');
    assert.equal((await fetch(new URL('/api/state', url))).status, 404);
    assert.equal((await fetch(new URL('%2e%2e%2findex.html', url))).status, 404);
    assert.equal((await fetch(url, { method: 'POST' })).status, 405);
    assert.equal(await new Promise((resolve, reject) => get(url, { headers: { Host: 'example.com' } }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject)), 403);
    assert.deepEqual(await (await upload(zip)).json(), { url });
  }
  assert.equal((await upload(Buffer.from('not a zip'))).status, 400);
  assert.equal((await upload(await archive('', true))).status, 400);
});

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

test('Failed trace bundles include retries and timeouts, exclude passed tests and open locally', async t => {
  const { root, base } = await fixture(t);
  const run = seed(root, 11);
  const paths = ['first/trace.zip', 'first-retry1/trace.zip', 'timeout/trace.zip', 'passed/trace.zip'];
  for (const path of paths) {
    mkdirSync(join(run.dir, 'results', path, '..'), { recursive: true });
    writeFileSync(join(run.dir, 'results', path), path);
  }
  const attachment = path => ({ name: 'trace', path: `results/${path}` });
  const manifest = { managedBy: 'scada-playwright-html-v1', id: run.id, started: 11, status: 'failed', tests: [
    { id: 'one', title: 'Первый', project: 'user', status: 'passed', attachments: [],
      failedTraces: paths.slice(0, 2).map((path, retry) => ({ path: `results/${path}`, retry })) },
    { id: 'two', title: 'Таймаут', status: 'timedout', attachments: [attachment(paths[2])] },
    { id: 'three', title: 'Пройден', status: 'passed', attachments: [attachment(paths[3])] },
  ] };
  writeFileSync(join(run.dir, 'run.json'), JSON.stringify(manifest));
  const state = await (await fetch(`${base}/api/state`)).json();
  const link = state.runs.find(item => item.id === run.id).failedTraceArchiveUrl;
  assert.equal(link, `/runs/${run.id}/failed-traces.zip`);
  const response = await fetch(`${base}${link}`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /failed-traces.zip/);
  const file = new File([await response.arrayBuffer()], 'errors.zip');
  const traces = await readTraceBundle(file);
  assert.deepEqual(traces.map(trace => [trace.title, trace.retry, trace.path]), [
    ['Первый', 0, paths[0]], ['Первый', 1, paths[1]], ['Таймаут', 0, paths[2]],
  ]);
  for (const trace of traces) assert.equal(await trace.file.text(), trace.path);
  assert.equal(existsSync(join(run.dir, 'failed-traces.zip')), false);
  writeFileSync(join(run.dir, 'run.json'), JSON.stringify({ ...manifest, status: 'running' }));
  assert.equal((await fetch(`${base}${link}`)).status, 409);
  writeFileSync(join(run.dir, 'run.json'), JSON.stringify({ ...manifest, status: 'passed', tests: [manifest.tests[2]] }));
  assert.equal((await fetch(`${base}${link}`)).status, 404);
});

test('The bundle reader rejects malformed and unsupported packages and recognizes ordinary traces', async () => {
  const { yazl } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
  async function archive(manifest, compress = false) {
    const zip = new yazl.ZipFile();
    if (manifest) zip.addBuffer(Buffer.from(JSON.stringify(manifest)), 'trace-bundle.json', { compress });
    zip.addBuffer(Buffer.from('trace'), 'one/trace.zip', { compress: false });
    zip.end();
    const chunks = [];
    for await (const chunk of zip.outputStream) chunks.push(chunk);
    return new File(chunks, 'bundle.zip');
  }
  assert.equal(await readTraceBundle(await archive()), null);
  await assert.rejects(readTraceBundle(new File(['broken'], 'bundle.zip')));
  const valid = { format: 'scada-failed-traces', version: 1, traces: [{ title: 'Тест', project: 'user', retry: 0, path: 'one/trace.zip' }] };
  for (const manifest of [
    { ...valid, version: 2 }, { ...valid, traces: [] },
    { ...valid, traces: [{ ...valid.traces[0], path: '../trace.zip' }] },
    { ...valid, traces: [{ ...valid.traces[0], path: 'missing.zip' }] },
    { ...valid, traces: [valid.traces[0], valid.traces[0]] },
  ]) await assert.rejects(readTraceBundle(await archive(manifest)));
  await assert.rejects(readTraceBundle(await archive(valid, true)));
});

test('A complete HTML report downloads for a passed run without exposing its manifest', async t => {
  const { root, base } = await fixture(t);
  const run = seed(root, 12);
  mkdirSync(join(run.dir, 'html', 'data'));
  writeFileSync(join(run.dir, 'html', 'data', 'a1.zip'), 'trace');
  const state = await (await fetch(`${base}/api/state`)).json();
  const item = state.runs.find(item => item.id === run.id);
  assert.equal(item.failedTraceArchiveUrl, null);
  assert.equal(item.reportArchiveUrl, `/runs/${run.id}/report.zip`);
  const response = await fetch(`${base}${item.reportArchiveUrl}`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /-report.zip/);
  const { yauzl } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
  const bytes = Buffer.from(await response.arrayBuffer());
  const zip = await new Promise((accept, reject) => yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, reader) => error ? reject(error) : accept(reader)));
  const names = [];
  await new Promise((accept, reject) => {
    zip.on('entry', entry => { names.push(entry.fileName); zip.readEntry(); });
    zip.on('error', reject);
    zip.on('end', accept);
    zip.readEntry();
  });
  assert.deepEqual(names.sort(), ['data/a1.zip', 'index.html']);
  assert.equal(existsSync(join(run.dir, 'report.zip')), false);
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
