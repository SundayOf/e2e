import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, promises as fs, writeFileSync, existsSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import fsSync from 'node:fs';
import * as storageHistory from './report-history.mjs';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import HistoryReporter, { pruneHistory, archiveResults, recoverRuns, acquireLock, isFullBase, setPinned, runName, runSections, historyState, historyStateAsync } from './report-history.mjs';
import { runTitle } from './report-ui/run-summary.mjs';

const { yazl } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
async function completeHtml(dir) {
  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from('{"files":[]}'), 'report.json');
  const chunks = [];
  const done = new Promise(accept => { zip.outputStream.on('data', chunk => chunks.push(chunk)); zip.outputStream.on('end', accept); });
  zip.end();
  await done;
  writeFileSync(join(dir, 'html', 'index.html'), `<template id="playwrightReportBase64">data:application/zip;base64,${Buffer.concat(chunks).toString('base64')}</template>`);
}

const marker = 'scada-playwright-html-v1';
const now = Date.UTC(2026, 10, 14);

for (const code of ['EPERM', 'EBUSY', 'EACCES', 'EIO']) test('Progress saves tolerate only temporary rename failures: ' + code, t => {
  const dir = run(fixture(t), 1);
  const file = join(dir, 'run.json');
  const before = readFileSync(file, 'utf8');
  const reporter = new HistoryReporter({ runDir: dir });
  reporter.tests = [{ id: 'one', status: 'running' }];
  const rename = fsSync.renameSync;
  let attempts = 0;
  fsSync.renameSync = (source, target) => {
    if (target === file && ++attempts <= 2) {
      assert.equal(readFileSync(file, 'utf8'), before, 'Старый манифест остаётся целым до успешной замены');
      throw Object.assign(new Error('Injected rename failure'), { code });
    }
    return rename(source, target);
  };
  syncBuiltinESMExports();
  try {
    const save = () => reporter.onTestEnd({ id: 'one', expectedStatus: 'passed' }, { status: 'passed', retry: 0, duration: 10, errors: [], attachments: [] });
    if (code === 'EIO') {
      assert.throws(save, { code });
      assert.equal(attempts, 1);
      assert.equal(readFileSync(file, 'utf8'), before);
    } else {
      save();
      assert.equal(attempts, 3);
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).tests[0].status, 'passed');
    }
    assert.ok(!readdirSync(dir).some(name => name.endsWith('.tmp')));
  } finally { fsSync.renameSync = rename; syncBuiltinESMExports(); }
});

test('A persistent rename refusal preserves the old manifest, reports failure and removes its temporary file', t => {
  const dir = run(fixture(t), 1);
  const file = join(dir, 'run.json');
  const before = readFileSync(file, 'utf8');
  const reporter = new HistoryReporter({ runDir: dir });
  const rename = fsSync.renameSync;
  let attempts = 0;
  fsSync.renameSync = (source, target) => {
    if (target === file) { attempts++; throw Object.assign(new Error('Injected persistent lock'), { code: 'EPERM' }); }
    return rename(source, target);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => reporter.saveProgress(), { code: 'EPERM' });
    assert.equal(attempts, 6);
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.ok(!readdirSync(dir).some(name => name.endsWith('.tmp')));
  } finally { fsSync.renameSync = rename; syncBuiltinESMExports(); }
});

test('Fully skipped runs are not marked as passed', () => {
  const reporter = new HistoryReporter({});
  reporter.total = 1;
  reporter.onTestEnd({}, { status: 'skipped', attachments: [] });
  reporter.onEnd({ status: 'passed' });
  assert.equal(reporter.status, 'skipped');
  reporter.total = 2;
  reporter.onEnd({ status: 'passed' });
  assert.equal(reporter.status, 'passed');
  reporter.onEnd({ status: 'failed' });
  assert.equal(reporter.status, 'failed');
});

test('Run names reflect the selected count even for a base classified as one test', () => {
  const table = title => ({ title, tags: ['@tags', '@tagtable', '@base'] });
  assert.equal(runName([table('Первый'), table('Второй')], 'selection'), 'Выборочные проверки');
  assert.equal(runName([table('Один кейс')], 'selection'), 'Один кейс');
  assert.equal(runName([table('Первый')], 'base'), 'Первый');
  assert.equal(runName([], 'selection'), 'Выборочные проверки');
  assert.equal(runName([table('Первый'), { title: 'Другой раздел', tags: ['@files'] }], 'selection'), 'Выборочные проверки');
  assert.equal(runTitle({ kind: 'base', name: 'Полная база', total: 1, selection: ['Первый'] }), 'Первый');
  assert.equal(runTitle({ kind: 'base', name: 'Полная база', total: 2, selection: ['Первый', 'Второй'] }), 'Выборочные проверки');
  assert.equal(runTitle({ total: 1, tests: [{ title: 'Прерванный тест' }] }), 'Прерванный тест');
});

test('Run sections reuse catalog case metadata and survive progress updates', t => {
  const tests = [
    { id: 'one', title: 'Первый', tags: ['@case-0076', '@tags', '@base'] },
    { id: 'two', title: 'Второй', tags: ['case-0076', '@case-0126'] },
    { id: 'unknown', title: 'Диагностика', tags: ['@permissions', '@unknown'] },
  ].map(test => ({ ...test, parent: { project: () => ({ name: 'user' }) } }));
  assert.deepEqual(runSections(tests), ['Теги', 'Файлы']);
  const root = fixture(t);
  const dir = run(root, 1);
  const reporter = new HistoryReporter({ runDir: dir });
  reporter.onBegin({ allTests: () => tests });
  reporter.onTestBegin(tests[0], { retry: 0 });
  const saved = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
  assert.equal(saved.name, 'Выборочные проверки');
  assert.equal(saved.total, 3);
  assert.deepEqual(saved.sections, ['Теги', 'Файлы']);
});
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'scada-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'runs'));
  return root;
}
function run(root, number, extra = {}, age = 0) {
  const id = `20261114T000000000Z-${number.toString(16).padStart(8, '0')}`;
  const dir = join(root, 'runs', id);
  mkdirSync(dir);
  const manifest = { managedBy: marker, id, started: now - age, status: 'passed', kind: 'selection', ...extra };
  writeFileSync(join(dir, 'run.json'), JSON.stringify(manifest));
  writeFileSync(join(dir, 'payload'), Buffer.alloc(100));
  return dir;
}

test('Async history preserves exact sizes, diagnostics, report links and ownership', async t => {
  const root = fixture(t);
  const attachments = [
    { name: 'Снимок', path: 'results/вход/снимок.png' },
    { name: 'Отсутствует', path: 'results/missing.png' },
    { name: 'Чужой', path: '../outside.txt' },
  ];
  const first = run(root, 1, { status: 'interrupted', tests: [{ id: 'one', title: 'Вход', status: 'passed', attachments }] });
  const active = run(root, 2, { status: 'running' });
  const unready = run(root, 3, { reportReady: false });
  mkdirSync(join(first, 'results', 'вход'), { recursive: true });
  mkdirSync(join(first, 'results', '.frames'));
  mkdirSync(join(first, 'html', 'extra', 'шрифты'), { recursive: true });
  writeFileSync(join(first, 'results', 'вход', 'снимок.png'), 'image');
  writeFileSync(join(first, 'results', 'вход', 'trace.zip'), 'trace');
  writeFileSync(join(first, 'results', '.frames', 'frame.png'), 'hidden');
  writeFileSync(join(first, 'html', 'index.html'), 'html');
  writeFileSync(join(first, 'html', 'extra', 'шрифты', 'шрифт.ttf'), 'font');
  writeFileSync(join(first, 'html', 'extra', '.last-run.json'), '{}');
  mkdirSync(join(unready, 'html'));
  writeFileSync(join(unready, 'html', 'index.html'), 'unready');
  const foreign = join(root, 'runs', 'foreign');
  mkdirSync(foreign);
  writeFileSync(join(foreign, 'large'), Buffer.alloc(1000));
  const state = await historyStateAsync(root);
  assert.deepEqual(state, historyState(root));
  assert.equal(state.runs.length, 3);
  const saved = state.runs.find(item => item.id === first.split(/[\\/]/).at(-1));
  assert.equal(saved.bytes, readFileSync(join(first, 'run.json')).length + 100 + 5 + 5 + 6 + 4 + 4 + 2);
  assert.deepEqual(new Set(saved.artifacts.map(file => file.name)), new Set(['вход/снимок.png', 'вход/trace.zip']));
  assert.match(saved.artifacts.find(file => file.name.endsWith('trace.zip')).traceUrl, /^\/trace\/index.html\?trace=/);
  assert.equal(saved.downloads[0].name, 'шрифты/шрифт.ttf');
  assert.equal(saved.tests[0].attachments.length, 1);
  assert.match(saved.tests[0].attachments[0].url, /\/attachments\/0\/0$/);
  assert.match(saved.reportUrl, /#\?q=/);
  assert.equal(state.runs.find(item => item.reportReady === false).reportUrl, null);
  assert.equal(state.temporaryBytes, readFileSync(join(active, 'run.json')).length + 100);
  assert.equal(state.bytes, state.savedBytes + state.temporaryBytes);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret'), 'outside');
  symlinkSync(outside, join(first, 'results', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const linked = await historyStateAsync(root);
  assert.deepEqual(linked, historyState(root));
  assert.equal(linked.runs.find(item => item.id === saved.id).artifactArchiveUrl, null);
  assert.equal(linked.bytes, state.bytes);
  assert.equal(linked.unreadable, true);
});

test('Async history bounds concurrent file measurements across all runs and waits for completion', async t => {
  const root = fixture(t);
  for (let n = 1; n <= 3; n++) {
    const dir = run(root, n);
    for (let i = 0; i < 16; i++) writeFileSync(join(dir, `file-${i}`), Buffer.alloc(i + 1));
  }
  const expected = historyState(root);
  const lstat = fs.lstat;
  let active = 0;
  let maximum = 0;
  t.mock.method(fs, 'lstat', async (...args) => {
    maximum = Math.max(maximum, ++active);
    try { await setTimeout(1); return await lstat(...args); }
    finally { active--; }
  });
  assert.deepEqual(await historyStateAsync(root), expected);
  assert.ok(maximum > 1 && maximum <= 8, `Global concurrency: ${maximum}`);
  assert.equal(active, 0);
});

for (const code of ['ENOENT', 'EACCES']) test(`Async history handles ${code} files and retries on the next read`, async t => {
  const root = fixture(t);
  const dir = run(root, 1);
  const expected = historyState(root);
  const lstat = fs.lstat;
  t.mock.method(fs, 'lstat', async (file, ...args) => {
    if (file === join(dir, 'payload')) throw Object.assign(new Error(code), { code });
    return lstat(file, ...args);
  });
  const state = await historyStateAsync(root);
  assert.equal(state.bytes, expected.bytes - 100);
  assert.equal(state.unreadable, code !== 'ENOENT');
  t.mock.restoreAll();
  assert.deepEqual(await historyStateAsync(root), expected);
});

for (const code of ['ENOENT', 'EACCES']) test(`Async history handles ${code} directories without losing readable runs`, async t => {
  const root = fixture(t);
  const inaccessible = run(root, 1);
  run(root, 2);
  const expected = historyState(root);
  const readdir = fs.readdir;
  t.mock.method(fs, 'readdir', async (directory, ...args) => {
    if (directory === inaccessible) throw Object.assign(new Error(code), { code });
    return readdir(directory, ...args);
  });
  const state = await historyStateAsync(root);
  assert.equal(state.bytes, expected.runs[0].bytes);
  assert.equal(state.runs[1].bytes, 0);
  assert.equal(state.unreadable, code !== 'ENOENT');
  t.mock.restoreAll();
  assert.deepEqual(await historyStateAsync(root), expected);
});

for (const phase of ['before listing', 'after listing', 'during file measurement']) test(`Async history rejects a directory replaced by a link ${phase}`, async t => {
  const root = fixture(t);
  const dir = run(root, 1);
  const results = join(dir, 'results');
  const file = join(results, 'note.txt');
  const outside = join(root, 'outside');
  mkdirSync(results);
  mkdirSync(outside);
  writeFileSync(file, 'own');
  writeFileSync(join(outside, 'note.txt'), Buffer.alloc(12345));
  let replaced = false;
  const replace = () => {
    if (replaced) return;
    replaced = true;
    storageHistory.inside(root, results);
    rmSync(results, { recursive: true, force: true });
    symlinkSync(outside, results, process.platform === 'win32' ? 'junction' : 'dir');
  };
  const readdir = fs.readdir;
  const lstat = fs.lstat;
  t.mock.method(fs, 'readdir', async (path, ...args) => {
    if (path === results && phase === 'before listing') replace();
    const entries = await readdir(path, ...args);
    if (path === results && phase === 'after listing') replace();
    return entries;
  });
  t.mock.method(fs, 'lstat', async (path, ...args) => {
    if (path === file && phase === 'during file measurement') replace();
    return lstat(path, ...args);
  });
  const measured = await storageHistory.measureRunStorage(root, dir.split(/[\\/]/).at(-1));
  assert.equal(replaced, true);
  assert.equal(measured.storage.payloadBytes, 100, 'Foreign directory bytes must never enter the summary');
  assert.equal(measured.storage.unreadable, true);
  assert.deepEqual(measured.storage.artifacts, []);
});

test('Async history rejects a file replaced by a symlink after directory discovery', async t => {
  const root = fixture(t);
  const dir = run(root, 1);
  mkdirSync(join(dir, 'results'));
  const file = join(dir, 'results', 'trace.zip');
  writeFileSync(file, 'trace');
  const expected = historyState(root);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep'), 'foreign');
  const lstat = fs.lstat;
  t.mock.method(fs, 'lstat', async (path, ...args) => {
    if (path === file) {
      rmSync(file);
      symlinkSync(outside, file, process.platform === 'win32' ? 'junction' : 'dir');
    }
    return lstat(path, ...args);
  });
  const state = await historyStateAsync(root);
  assert.equal(state.bytes, expected.bytes - 5);
  assert.equal(state.unreadable, true);
  assert.deepEqual(state.runs[0].artifacts, []);
  assert.equal(state.runs[0].artifactArchiveUrl, null);
  assert.deepEqual(state, historyState(root));
});

test('Completed results survive interruption and retries replace the previous attempt', t => {
  const root = fixture(t);
  const dir = run(root, 1, { status: 'running' });
  const reporter = new HistoryReporter({ root, runDir: dir });
  const tests = ['Первый', 'Второй', 'Третий'].map((title, id) => ({
    id: String(id), title, tags: [], expectedStatus: 'passed', parent: { project: () => ({ name: 'user' }) },
  }));
  reporter.onBegin({ allTests: () => tests });
  const artifact = join(dir, 'results', 'снимок.png');
  mkdirSync(join(dir, 'results'));
  writeFileSync(artifact, 'image');
  const trace = join(dir, 'results', 'trace.zip');
  writeFileSync(trace, 'trace');
  reporter.onTestBegin(tests[0], { retry: 0 });
  reporter.onTestEnd(tests[0], { status: 'failed', retry: 0, duration: 100, errors: [{ message: 'Первая попытка' }], attachments: [{ name: 'trace', path: trace }] });
  reporter.onTestBegin(tests[0], { retry: 1 });
  reporter.onTestEnd(tests[0], { status: 'passed', retry: 1, duration: 50, errors: [], attachments: [{ name: 'Снимок', path: artifact }] });
  reporter.onTestBegin(tests[1], { retry: 0 });
  const saved = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
  assert.deepEqual(saved.tests.map(test => test.status), ['passed', 'running', 'notRun']);
  assert.equal(saved.tests[0].retry, 1);
  assert.deepEqual(saved.tests[0].errors, []);
  assert.equal(saved.tests[0].duration, 50);
  assert.deepEqual(saved.tests[0].failedTraces, [{ path: 'results/trace.zip', retry: 0 }]);
  recoverRuns(root);
  const state = historyState(root).runs[0];
  assert.equal(state.status, 'interrupted');
  assert.equal(state.reportUrl, null);
  assert.deepEqual(state.tests.map(test => test.status), ['passed', 'interrupted', 'notRun']);
  assert.equal(state.tests[0].project, 'user');
  assert.match(state.tests[0].attachments[0].url, /\/attachments\/0\/0$/);
  assert.ok(existsSync(artifact));
});

test('Interrupted runs expose diagnostics without treating temporary frames as individual downloads', async t => {
  const root = fixture(t);
  const dir = run(root, 1, { status: 'interrupted', total: 102 });
  mkdirSync(join(dir, 'results', 'login'), { recursive: true });
  mkdirSync(join(dir, 'results', '.playwright-artifacts', 'resources'), { recursive: true });
  writeFileSync(join(dir, 'results', '.playwright-artifacts', 'resources', 'frame.jpeg'), 'frame');
  writeFileSync(join(dir, 'results', 'write.tmp'), 'partial');
  assert.equal(historyState(root).runs[0].artifactArchiveUrl, null);
  writeFileSync(join(dir, 'results', 'login', 'trace.zip'), 'trace');
  writeFileSync(join(dir, 'results', 'login', 'screenshot.png'), 'image');
  writeFileSync(join(dir, 'results', '.playwright-artifacts', 'resources', 'frame.jpeg'), 'frame');
  let result = historyState(root).runs[0];
  assert.equal(result.reportUrl, null);
  assert.deepEqual(result.artifacts.map(file => file.name), ['login/screenshot.png', 'login/trace.zip']);
  assert.match(result.artifacts[1].traceUrl, /^\/trace\/index\.html\?trace=/);
  assert.match(result.artifactArchiveUrl, /\/artifacts\.zip$/);
  mkdirSync(join(dir, 'html'));
  await completeHtml(dir);
  result = historyState(root).runs[0];
  assert.match(result.reportUrl, /#\?q=/);
  assert.ok(decodeURIComponent(result.reportUrl).includes('s:skipped'));
  assert.ok(decodeURIComponent(result.reportUrl).includes('s:passed'));
});

test('Retention keeps the latest, pinned and five full base runs', t => {
  const root = fixture(t);
  const dirs = Array.from({ length: 28 }, (_, i) => run(root, i, { kind: i < 6 ? 'base' : 'selection' }, (28 - i) * 1000));
  writeFileSync(join(dirs[6], '.keep'), 'bug');
  const unknown = join(root, 'runs', 'user-data');
  mkdirSync(unknown);
  pruneHistory(root, { now, maxRuns: 2 });
  assert.equal(existsSync(dirs[0]), false);
  for (const i of [1, 2, 3, 4, 5, 6, 26, 27]) assert.ok(existsSync(dirs[i]));
  assert.ok(existsSync(unknown));
});

test('Age and size limits remove old unprotected results', t => {
  const root = fixture(t);
  const day = 86400000;
  const expired = run(root, 1, {}, 8 * day);
  const failed = run(root, 2, { status: 'failed' }, 8 * day);
  const latest = run(root, 3);
  pruneHistory(root, { now });
  assert.equal(existsSync(expired), false);
  assert.ok(existsSync(failed));
  const result = pruneHistory(root, { now, maxBytes: 1 });
  assert.equal(existsSync(failed), false);
  assert.ok(existsSync(latest));
  assert.ok(result.overBudget);
});

test('Linked directories are not traversed or deleted', t => {
  const root = fixture(t);
  const outside = mkdtempSync(join(tmpdir(), 'scada-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'important'), 'keep');
  const target = run(root, 1, {}, 40 * 86400000);
  symlinkSync(outside, join(target, 'external'), process.platform === 'win32' ? 'junction' : 'dir');
  run(root, 2);
  pruneHistory(root, { now, maxBytes: 1 });
  assert.ok(existsSync(target));
  assert.equal(readFileSync(join(outside, 'important'), 'utf8'), 'keep');
});

test('Verified attachments are deduplicated and extra files are kept', async t => {
  const root = fixture(t);
  const dir = run(root, 1);
  const output = join(dir, 'results');
  mkdirSync(output);
  mkdirSync(join(dir, 'html', 'data'), { recursive: true });
  await completeHtml(dir);
  const source = join(output, 'trace.zip');
  const bytes = Buffer.from('trace contents');
  writeFileSync(source, bytes);
  const name = createHash('sha1').update(bytes).digest('hex') + '.zip';
  writeFileSync(join(dir, 'html', 'data', name), bytes);
  writeFileSync(join(output, 'download.ttf'), 'font');
  await archiveResults(dir, output, [source]);
  assert.equal(existsSync(output), false);
  assert.equal(readFileSync(join(dir, 'html', 'extra', 'download.ttf'), 'utf8'), 'font');
  assert.equal(existsSync(join(dir, 'html', 'extra', 'trace.zip')), false);
});

test('Missing or corrupt attachments prevent result deletion', async t => {
  const root = fixture(t);
  const dir = run(root, 1);
  const output = join(dir, 'results');
  mkdirSync(output);
  mkdirSync(join(dir, 'html'));
  writeFileSync(join(dir, 'html', 'index.html'), 'report');
  const source = join(output, 'trace.zip');
  writeFileSync(source, 'trace');
  await assert.rejects(archiveResults(dir, output, [source]), /incomplete/);
  assert.ok(existsSync(source));
  await completeHtml(dir);
  await assert.rejects(archiveResults(dir, output, [source]));
  assert.ok(existsSync(source));
  mkdirSync(join(dir, 'html', 'data'));
  const name = createHash('sha1').update('trace').digest('hex') + '.zip';
  writeFileSync(join(dir, 'html', 'data', name), 'damaged');
  await assert.rejects(archiveResults(dir, output, [source]), /verification/);
  assert.ok(existsSync(source));
});

test('An active lock prevents concurrent runs and recovery preserves interrupted status', async t => {
  const root = fixture(t);
  const release = await acquireLock(root);
  await assert.rejects(acquireLock(root), /active|актив/i);
  await release();
  const dir = run(root, 1, { status: 'running' });
  recoverRuns(root);
  assert.equal(JSON.parse(readFileSync(join(dir, 'run.json'))).status, 'interrupted');
  assert.ok(existsSync(join(dir, 'payload')));
});

test('Only a dead process lock is removed after forced termination', async t => {
  const root = fixture(t);
  const dir = join(root, 'runs', '20261114T000000000Z-00000001');
  const module = new URL('./report-history.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { startRun } from ${JSON.stringify(module)};
    await startRun(${JSON.stringify({ root, runDir: dir, kind: 'selection' })});
    process.kill(process.pid, 'SIGKILL');
  `], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(child.error && new Error(`${child.error.message}\n${child.stdout}\n${child.stderr}`));
  assert.notEqual(child.status, 0);
  assert.ok(existsSync(join(root, '.active.json')), child.stdout + child.stderr);
  const release = await acquireLock(root);
  recoverRuns(root);
  assert.equal(JSON.parse(readFileSync(join(dir, 'run.json'))).status, 'interrupted');
  await release();
  assert.equal(existsSync(join(root, '.active.json')), false);
  writeFileSync(join(root, '.active.json'), '{');
  await assert.rejects(acquireLock(root), /unknown\/foreign/);
  assert.equal(readFileSync(join(root, '.active.json'), 'utf8'), '{');
  writeFileSync(join(root, '.active.json'), JSON.stringify({ context: 'another-container', pid: 123 }));
  await assert.rejects(acquireLock(root), /unknown\/foreign/);
});

test('Only known managed runs can be pinned', t => {
  const root = fixture(t);
  const dir = run(root, 1);
  setPinned(root, 'latest', true);
  assert.ok(existsSync(join(dir, '.keep')));
  setPinned(root, 'latest', false);
  assert.equal(existsSync(join(dir, '.keep')), false);
  assert.throws(() => setPinned(root, '../outside', true), /Unknown report/);
});

test('Full base detection matches the exact test set for each role', () => {
  const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
  for (const project of ['user', 'admin']) {
    const discovery = spawnSync(process.execPath, [cli, 'test', '--project', project, '--grep', '@base', '--list', '--reporter=json'], { encoding: 'utf8' });
    assert.equal(discovery.status, 0, discovery.stderr);
    const tests = [];
    const collect = suites => { for (const suite of suites) { for (const spec of suite.specs || []) { for (const test of spec.tests) tests.push({ id: spec.id, tags: spec.tags, projectName: test.projectName }); } collect(suite.suites || []); } };
    collect(JSON.parse(discovery.stdout).suites);
    assert.ok(tests.length > 1);
    assert.equal(isFullBase(tests, resolve('playwright.config.ts')), true, project);
    assert.equal(isFullBase(tests.slice(0, 1), resolve('playwright.config.ts')), false);
  }
});


test('Light history uses saved storage without traversing payload and counts manifest and pin exactly', async t => {
  const root = fixture(t);
  const dir = run(root, 1, { status: 'interrupted', reportReady: false,
    tests: [{ id: 'one', title: 'Check', status: 'passed', attachments: [{ name: 'Shot', path: 'results/shot.png' }] }] });
  mkdirSync(join(dir, 'results', '.frames'), { recursive: true });
  mkdirSync(join(dir, 'html', 'extra'), { recursive: true });
  writeFileSync(join(dir, 'results', 'shot.png'), 'shot');
  writeFileSync(join(dir, 'results', '.frames', 'frame'), 'frame');
  writeFileSync(join(dir, 'html', 'extra', 'note.txt'), 'note');
  writeFileSync(join(dir, 'html', 'index.html'), 'partial html');
  const id = dir.split(/[\\/]/).at(-1);
  const measured = await storageHistory.measureRunStorage(root, id);
  assert.equal(storageHistory.saveRunStorage(root, measured), true);
  setPinned(root, id, true);
  const expected = historyState(root);
  const readdir = fsSync.readdirSync;
  const lstat = fsSync.lstatSync;
  fsSync.readdirSync = (path, ...args) => {
    assert.equal(path, join(root, 'runs'), 'Light read must only list run directories');
    return readdir(path, ...args);
  };
  fsSync.lstatSync = (path, ...args) => {
    assert.ok(!String(path).includes('shot.png') && !String(path).includes('note.txt') && !String(path).includes('.frames'));
    return lstat(path, ...args);
  };
  syncBuiltinESMExports();
  let state;
  try { state = storageHistory.readHistory(root); }
  finally { fsSync.readdirSync = readdir; fsSync.lstatSync = lstat; syncBuiltinESMExports(); }
  assert.deepEqual(state, expected);
  assert.equal(state.runs[0].reportUrl, null);
  assert.equal(state.runs[0].tests[0].attachments.length, 1);
  assert.equal(state.runs[0].artifacts.length, 1);
  assert.equal(state.runs[0].downloads.length, 1);
  assert.equal(state.runs[0].fileCount, 7);
  assert.equal(state.storageComplete, true);
  assert.equal(state.runs[0].storageMeasuredAt, measured.storage.measuredAt);
});

test('Legacy and invalid storage are unknown while matching live measurements are read without writes', async t => {
  const root = fixture(t);
  const dir = run(root, 1, { status: 'running', tests: [{ id: 'one', title: 'Check', status: 'passed', attachments: [
    { name: 'Missing', path: 'results/missing.png' }, { name: 'Escape', path: '../secret' },
    { name: 'Absolute', path: 'C:/secret' }, { name: 'Traversal', path: 'results/a/../secret' },
  ] }] });
  const id = dir.split(/[\\/]/).at(-1);
  const before = readFileSync(join(dir, 'run.json'), 'utf8');
  let state = storageHistory.readHistory(root);
  assert.equal(state.runs[0].bytes, null);
  assert.equal(state.runs[0].fileCount, null);
  assert.equal(state.runs[0].tests[0].attachments.length, 1);
  assert.match(state.runs[0].tests[0].attachments[0].url, /attachments\/0\/0$/);
  assert.equal(state.unknownRuns, 1);
  assert.equal(state.bytes, 0);
  assert.equal(state.storageComplete, false);
  const measured = await storageHistory.measureRunStorage(root, id);
  assert.equal(readFileSync(join(dir, 'run.json'), 'utf8'), before);
  assert.equal(storageHistory.saveRunStorage(root, measured), false);
  state = storageHistory.readHistory(root, new Map([[id, measured]]));
  assert.equal(state.unknownRuns, 0);
  assert.equal(state.temporaryBytes, historyState(root).bytes);
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ ...JSON.parse(before), status: 'interrupted' }));
  assert.equal(storageHistory.saveRunStorage(root, measured), false);
  assert.equal(storageHistory.readHistory(root, new Map([[id, measured]])).unknownRuns, 1);
  for (const storage of [null, { ...measured.storage, version: 99 }, { ...measured.storage, payloadBytes: -1 },
    { ...measured.storage, payloadFiles: Infinity }, { ...measured.storage, artifacts: [{ path: 'results/../secret', bytes: 1 }] },
    { ...measured.storage, downloads: [{ path: '/secret', bytes: 1 }] },
    { ...measured.storage, artifacts: [{ path: 'results/.private/secret', bytes: 1 }] },
    { ...measured.storage, artifacts: {} }]) {
    writeFileSync(join(dir, 'run.json'), JSON.stringify({ ...JSON.parse(before), status: 'interrupted', storage }));
    assert.equal(storageHistory.readHistory(root).unknownRuns, 1);
  }
  const latest = await storageHistory.measureRunStorage(root, id);
  rmSync(dir, { recursive: true });
  assert.equal(storageHistory.saveRunStorage(root, latest), false);
  await assert.rejects(storageHistory.measureRunStorage(root, '../outside'), /Unknown|Unsafe/);
});

test('Selected storage measurement bounds I/O and preserves unreadable evidence', async t => {
  const root = fixture(t);
  const dir = run(root, 1);
  const other = run(root, 2);
  for (let i = 0; i < 24; i++) writeFileSync(join(dir, `file-${i}`), 'file');
  const id = dir.split(/[\\/]/).at(-1);
  const lstat = fs.lstat;
  const readdir = fs.readdir;
  let active = 0;
  let maximum = 0;
  t.mock.method(fs, 'readdir', async (path, ...args) => {
    assert.notEqual(path, other);
    return readdir(path, ...args);
  });
  t.mock.method(fs, 'lstat', async (path, ...args) => {
    maximum = Math.max(maximum, ++active);
    try {
      await setTimeout(1);
      if (path === join(dir, 'payload')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return await lstat(path, ...args);
    } finally { active--; }
  });
  const measured = await storageHistory.measureRunStorage(root, id);
  assert.ok(maximum > 1 && maximum <= 8);
  assert.equal(active, 0);
  assert.equal(measured.storage.unreadable, true);
  assert.equal(storageHistory.saveRunStorage(root, measured), true);
  const state = storageHistory.readHistory(root);
  assert.equal(state.unreadable, true);
  assert.equal(state.storageComplete, false);
});

test('Reporter finalizes its storage after archiving and autoCleanup false never scans older payload', async t => {
  const root = fixture(t);
  const dir = run(root, 1, { status: 'running' });
  run(root, 2);
  const settings = storageHistory.getSettings(root);
  storageHistory.updateSettings(root, { ...settings, autoCleanup: false });
  mkdirSync(join(dir, 'results'));
  mkdirSync(join(dir, 'html'));
  writeFileSync(join(dir, 'results', 'note.txt'), 'note');
  await completeHtml(dir);
  const reporter = new HistoryReporter({ root, runDir: dir });
  reporter.output = join(dir, 'results');
  reporter.status = 'passed';
  reporter.total = 1;
  const readdir = fsSync.readdirSync;
  const scanned = [];
  fsSync.readdirSync = (path, ...args) => { scanned.push(String(path)); return readdir(path, ...args); };
  syncBuiltinESMExports();
  try { await reporter.onExit(); }
  finally { fsSync.readdirSync = readdir; syncBuiltinESMExports(); }
  assert.ok(!scanned.some(path => path.endsWith('00000002')), 'Older payload must not be scanned on finalization');
  const manifest = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
  assert.equal(manifest.status, 'passed');
  assert.equal(manifest.reportReady, true);
  assert.equal(manifest.storage.version, 1);
  assert.equal(manifest.storage.artifacts.length, 0);
  assert.equal(manifest.storage.downloads.length, 1);
  assert.equal(existsSync(join(dir, 'results')), false);
  const saved = storageHistory.readHistory(root).runs.find(item => item.id === manifest.id);
  assert.ok(saved.reportUrl);
  assert.equal(saved.bytes, historyState(root).runs.find(item => item.id === manifest.id).bytes);
});


test('Failed archive finalization preserves raw diagnostics and partial HTML in one manifest update', async t => {
  const root = fixture(t);
  const dir = run(root, 1, { status: 'running' });
  storageHistory.updateSettings(root, { ...storageHistory.getSettings(root), autoCleanup: false });
  mkdirSync(join(dir, 'results'));
  mkdirSync(join(dir, 'html'));
  writeFileSync(join(dir, 'results', 'trace.zip'), 'raw trace');
  writeFileSync(join(dir, 'html', 'index.html'), 'partial report');
  const reporter = new HistoryReporter({ root, runDir: dir });
  reporter.output = join(dir, 'results');
  reporter.status = 'interrupted';
  const rename = fsSync.renameSync;
  let manifestWrites = 0;
  fsSync.renameSync = (source, target) => {
    if (target === join(dir, 'run.json')) manifestWrites++;
    return rename(source, target);
  };
  syncBuiltinESMExports();
  try { await reporter.onExit(); }
  finally { fsSync.renameSync = rename; syncBuiltinESMExports(); }
  const manifest = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
  assert.equal(manifestWrites, 1);
  assert.equal(manifest.reportReady, false);
  assert.equal(manifest.status, 'interrupted');
  assert.match(manifest.archiveError, /incomplete/);
  assert.equal(manifest.storage.payloadFiles, 3);
  assert.equal(manifest.storage.rawFiles, 1);
  assert.ok(existsSync(join(dir, 'results', 'trace.zip')));
  assert.deepEqual(storageHistory.readHistory(root), historyState(root));
  assert.equal(storageHistory.readHistory(root).runs[0].reportUrl, null);
});

test('Selected storage rejects linked manifests and never reads foreign payload', async t => {
  const root = fixture(t);
  const dir = run(root, 1);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  const manifest = join(dir, 'run.json');
  writeFileSync(join(outside, 'run.json'), readFileSync(manifest));
  rmSync(manifest);
  symlinkSync(join(outside, 'run.json'), manifest, process.platform === 'win32' ? 'file' : undefined);
  const id = dir.split(/[\\/]/).at(-1);
  await assert.rejects(storageHistory.measureRunStorage(root, id), /Unknown report/);
  assert.deepEqual(storageHistory.readHistory(root).runs, []);
});
