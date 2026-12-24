import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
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
  assert.deepEqual(names.sort(), ['login/error-context.md', 'login/trace.zip']);
  assert.equal(existsSync(join(run.dir, 'artifacts.zip')), false);
  assert.equal((await fetch(`${base}/runs/${run.id}/artifacts/private.txt`)).status, 404);
  assert.notEqual((await fetch(`${base}/runs/${run.id}/artifacts/%2e%2e%2frun.json`)).status, 200);
  assert.notEqual((await fetch(`${base}/trace/%2e%2e%2fpackage.json`)).status, 200);
  assert.equal((await fetch(`${base}/runs/20261114T000000000Z-ffffffff/artifacts.zip`)).status, 404);
});

test('Interrupted run downloads exclude loose temporary artifacts and internal metadata', async t => {
  const { root, base } = await fixture(t);
  const run = seed(root, 13);
  const data = {
    'run.json.stale.tmp': 'old manifest', '.env': 'fixture only',
    'results/bad/trace.zip': 'finished trace', 'results/bad/screenshot.png': 'image',
    'results/bad/write.tmp': 'partial', 'results/passed/trace.zip': 'passed trace',
    'results/.last-run.json': '{}', 'results/.playwright-artifacts-0/traces/partial.zip': 'partial trace',
    'html/data/trace.zip': 'finished trace', 'html/data/attachment.tmp': 'attached diagnostic',
    'html/extra/download.xlsx': 'download', 'html/extra/.last-run.json': '{}',
    'html/extra/.playwright-artifacts-0/resources/frame.jpeg': 'frame',
    'html/extra/write.tmp': 'partial', 'html/index.html.tmp': 'partial html',
  };
  for (const [path, content] of Object.entries(data)) {
    mkdirSync(join(run.dir, path, '..'), { recursive: true });
    writeFileSync(join(run.dir, path), content);
  }
  writeFileSync(join(run.dir, 'run.json'), JSON.stringify({ managedBy: 'scada-playwright-html-v1', id: run.id,
    started: 13, status: 'interrupted', reportReady: true, tests: [
      { id: 'one', title: 'Прерван', status: 'interrupted', attachments: [{ name: 'trace', path: 'results/bad/trace.zip' }],
        failedTraces: ['results/bad/trace.zip', 'results/.playwright-artifacts-0/traces/partial.zip'].map(path => ({ path, retry: 0 })) },
      { id: 'two', title: 'Пройден', status: 'passed', attachments: [{ name: 'trace', path: 'results/passed/trace.zip' }] },
    ] }));
  const { yauzl } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
  for (const [type, expected] of [
    ['artifacts', ['bad/trace.zip', 'bad/screenshot.png', 'passed/trace.zip']],
    ['report', ['index.html', 'data/trace.zip', 'data/attachment.tmp', 'extra/download.xlsx']],
    ['failed-traces', ['bad/trace.zip', 'trace-bundle.json']],
  ]) {
    const response = await fetch(`${base}/runs/${run.id}/${type}.zip`);
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    const zip = await new Promise((resolve, reject) => yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, zip) => error ? reject(error) : resolve(zip)));
    const names = [];
    await new Promise((resolve, reject) => {
      zip.on('entry', entry => { names.push(entry.fileName); zip.readEntry(); });
      zip.on('error', reject); zip.on('end', resolve); zip.readEntry();
    });
    assert.deepEqual(names.sort(), expected.sort(), type);
    if (type === 'failed-traces') {
      const traces = await readTraceBundle(new File([bytes], 'errors.zip'));
      assert.deepEqual(traces.map(trace => trace.path), ['bad/trace.zip']);
      assert.equal(await traces[0].file.text(), 'finished trace');
    }
  }
  assert.equal(existsSync(join(run.dir, 'results/.playwright-artifacts-0/traces/partial.zip')), true);
  writeFileSync(join(run.dir, 'run.json'), JSON.stringify({ managedBy: 'scada-playwright-html-v1', id: run.id, started: 13, status: 'running' }));
  assert.equal((await fetch(`${base}/runs/${run.id}/diagnostics.zip`)).status, 404);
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
async function zipContents(bytes) {
  const { yauzl } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
  const zip = await new Promise((resolve, reject) => yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, zip) => error ? reject(error) : resolve(zip)));
  const entries = new Map();
  await new Promise((resolve, reject) => {
    zip.on('error', reject); zip.on('end', resolve);
    zip.on('entry', entry => zip.openReadStream(entry, (error, stream) => {
      if (error) return reject(error);
      const chunks = [];stream.on('error', reject);stream.on('data', chunk => chunks.push(chunk));
      stream.on('end', () => { entries.set(entry.fileName, Buffer.concat(chunks));zip.readEntry(); });
    }));zip.readEntry();
  });return entries;
}

test('Raw archives and recovered traces preserve originals and isolate test IDs and retries', async t => {
  const { root, base, post } = await fixture(t);
  const { id, dir } = seed(root, 31);
  const recording = join(dir, 'results', '.playwright-artifacts-0', 'traces');
  mkdirSync(join(recording, 'screencast'), { recursive: true });
  const data = { managedBy: 'scada-playwright-html-v1', id, started: 31, status: 'interrupted', reportReady: false,
    tests: [{ id: 'one', title: 'First', status: 'interrupted', attachments: [], retry: 1 }] };
  writeFileSync(join(dir, 'run.json'), JSON.stringify(data));
  const lines = [{ type: 'context-options', version: 10 }, { type: 'screencast-frame', sha1: 'first.jpeg' }, { type: 'screencast-frame', file: 'screencast/page@one.jpeg' }].map(JSON.stringify).join('\n') + '\n{"type":';
  writeFileSync(join(recording, 'one-retry1.trace'), lines);
  writeFileSync(join(recording, 'one-retry1.network'), JSON.stringify({ type: 'resource-snapshot', snapshot: { response: { content: { _sha1: 'body.txt', _file: 'resources/style.css' } } } }));
  mkdirSync(join(recording, 'resources'));
  writeFileSync(join(recording, 'resources', 'body.txt'), 'response');
  writeFileSync(join(recording, 'resources', 'style.css'), 'body { color: red }');
  writeFileSync(join(recording, 'one.trace'), '{"type":"context-options"}\n');
  writeFileSync(join(recording, 'one-other.trace'), '{"type":"context-options"}\n');
  writeFileSync(join(recording, 'screencast', 'first.jpeg'), 'frame');
  writeFileSync(join(recording, 'screencast', 'page@one.jpeg'), 'new frame');
  writeFileSync(join(recording, 'screencast', 'foreign.jpeg'), 'foreign');
  const getDiagnostics = () => fetch(`${base}/api/run-diagnostics?id=${id}`).then(response => response.json());
  assert.deepEqual((await getDiagnostics()).tests[0].recoverable, [0, 1]);
  assert.equal((await post('recover-trace', { id, testId: 'one', retry: 1 }, { 'X-Report-Token': 'wrong' })).status, 403);
  assert.equal((await post('recover-trace', { id, testId: 'foreign', retry: 1 })).status, 400);
  assert.equal((await post('recover-trace', { id, testId: 'one', retry: 1 })).status, 200);
  const test = (await getDiagnostics()).tests[0];
  assert.deepEqual(test.recoverable, [0]);
  assert.equal(test.traces[0].recovered, 'partial');
  const entries = await zipContents(Buffer.from(await (await fetch(`${base}${test.traces[0].url}`)).arrayBuffer()));
  assert.deepEqual([...entries.keys()].sort(), ['one-retry1.network', 'one-retry1.trace', 'resources/body.txt', 'resources/first.jpeg', 'resources/style.css', 'screencast/page@one.jpeg']);
  assert.equal(entries.get('one-retry1.trace').toString().trim().split('\n').length, 3);
  assert.equal(readFileSync(join(recording, 'one-retry1.trace'), 'utf8'), lines);
  assert.equal(JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')).status, 'interrupted');
  assert.equal((await post('recover-trace', { id, testId: 'one', retry: 1 })).status, 400);
  const legacy = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
  delete legacy.tests[0].failedTraces[0].recoveryVersion;
  writeFileSync(join(dir, 'run.json'), JSON.stringify(legacy));
  assert.equal((await post('recover-trace', { id, testId: 'one', retry: 1 })).status, 200);
  const rebuilt = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
  assert.equal(rebuilt.tests[0].failedTraces.length, 1);
  assert.equal(rebuilt.tests[0].failedTraces[0].recoveryVersion, 2);
  const archive = await zipContents(Buffer.from(await (await fetch(`${base}/runs/${id}/archive.zip`)).arrayBuffer()));
  assert.equal(archive.has('run.json'), true);
  assert.equal(archive.has('results/.playwright-artifacts-0/traces/one-retry1.trace'), true);
  assert.equal(archive.has('results/.playwright-artifacts-0/traces/screencast/foreign.jpeg'), true);
  const bundle = await zipContents(Buffer.from(await (await fetch(`${base}/runs/${id}/failed-traces.zip`)).arrayBuffer()));
  assert.deepEqual([...bundle.keys()].sort(), ['recovered/one-retry1/trace.zip', 'trace-bundle.json']);
  assert.equal((await fetch(`${base}/api/run-diagnostics?id=../../bad`)).status, 404);
});

test('Recovery rejects ambiguous workers, broken middle records and unsafe resource paths', async t => {
  const { root, base, post } = await fixture(t);
  const { id, dir } = seed(root, 32);
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ managedBy: 'scada-playwright-html-v1', id, started: 32,
    status: 'failed', reportReady: false, tests: [{ id: 'one', title: 'First', status: 'failed', attachments: [] }] }));
  const first = join(dir, 'results', '.playwright-artifacts-0', 'traces');
  const second = join(dir, 'results', '.playwright-artifacts-1', 'traces');
  for (const folder of [first, second]) { mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, 'one.trace'), '{"type":"context-options"}\n'); }
  let diagnostics = await (await fetch(`${base}/api/run-diagnostics?id=${id}`)).json();
  assert.deepEqual(diagnostics.tests[0].recoverable, []);
  assert.equal((await post('recover-trace', { id, testId: 'one', retry: 0 })).status, 400);
  rmSync(join(second, 'one.trace'));
  for (const text of ['{"type":"context-options"}\nbad\n{}\n', '{"type":"context-options","sha1":"../secret"}\n', '{"type":"context-options","_file":"../secret"}\n']) {
    writeFileSync(join(first, 'one.trace'), text);
    assert.equal((await post('recover-trace', { id, testId: 'one', retry: 0 })).status, 400);
    assert.equal(existsSync(join(dir, 'results', 'recovered', 'one-retry0', 'trace.zip')), false);
  }
});

test('Trace bundles retain interrupted attempts classified as skipped in HTML', async t => {
  const { root, base } = await fixture(t);
  const { id, dir } = seed(root, 33);
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ managedBy: 'scada-playwright-html-v1', id, started: 33,
    status: 'interrupted', reportReady: true, tests: [{ id: 'one', title: 'Interrupted', status: 'interrupted',
      attachments: [{ name: 'trace', path: 'results/one/trace.zip' }] }] }));
  const { yazl } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from(JSON.stringify({ files: [{ fileId: 'one' }] })), 'report.json');
  zip.addBuffer(Buffer.from(JSON.stringify({ tests: [
    { testId: 'one', title: 'Interrupted', projectName: 'user', outcome: 'skipped', results: [
      { status: 'interrupted', retry: 0, attachments: [{ name: 'trace', path: 'data/a1.zip' }] }] },
    { testId: 'two', title: 'Skipped', outcome: 'skipped', results: [
      { status: 'skipped', retry: 0, attachments: [{ name: 'trace', path: 'data/a2.zip' }] }] },
    { testId: 'three', title: 'Expected failure', outcome: 'expected', results: [
      { status: 'failed', retry: 0, attachments: [{ name: 'trace', path: 'data/a3.zip' }] }] },
  ] })), 'one.json');
  zip.end();const chunks = [];for await (const chunk of zip.outputStream) chunks.push(chunk);
  writeFileSync(join(dir, 'html', 'index.html'), `<template id="playwrightReportBase64">data:application/zip;base64,${Buffer.concat(chunks).toString('base64')}</template>`);
  mkdirSync(join(dir, 'html', 'data'));
  for (const name of ['a1', 'a2', 'a3']) writeFileSync(join(dir, 'html', 'data', `${name}.zip`), name);
  const response = await fetch(`${base}/runs/${id}/failed-traces.zip`);
  assert.equal(response.status, 200);
  const entries = await readTraceBundle(new File([await response.arrayBuffer()], 'errors.zip'));
  assert.deepEqual(entries.map(entry => [entry.title, entry.retry]), [['Interrupted', 0]]);
  assert.equal(await entries[0].file.text(), 'a1');
});
