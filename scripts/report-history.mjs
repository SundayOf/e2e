import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, createWriteStream, existsSync, linkSync, lstatSync, mkdirSync, promises as fs, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { hostname } from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { sections } from './test-catalog.mjs';
import { runTitle } from './report-ui/run-summary.mjs';

const require = createRequire(import.meta.url);
const { yauzl, yazl } = require('playwright-core/lib/utilsBundle');

const marker = 'scada-playwright-html-v1';
const day = 86400000;
const executionContext = `${process.platform}:${hostname()}:${process.platform === 'linux' ? readlinkSync('/proc/self/ns/net') : 'host'}`;
const manifestRevision = Symbol('manifestRevision');
const storageVersion = 1;
const traceRecoveryVersion = 2;
const idPattern = /^\d{8}T\d{9}Z-[a-f0-9]{8}$/;
const defaultSettings = Object.freeze({ maxRuns: 20, passedDays: 7, failedDays: 30, keepBase: 5, maxBytes: 2 * 1024 ** 3, autoCleanup: true, protectLatest: true });
const hash = (bytes, algorithm = 'sha256') => createHash(algorithm).update(bytes).digest('hex');
function save(file, value) {
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2));
  try {
    for (let attempt = 0; ; attempt++) {
      try { renameSync(temp, file); return; }
      catch (error) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt === 5) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * 2 ** attempt);
      }
    }
  } catch (error) {
    try { rmSync(temp, { force: true }); }
    catch { /* Сохраняем исходную ошибку, если временный файл тоже занят. */ }
    throw error;
  }
}
export function inside(root, target) {
  const path = relative(resolve(root), resolve(target));
  if (!path || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) throw new Error(`Unsafe report path: ${target}`);
  let current = resolve(root);
  for (let ancestor = current; ; ancestor = dirname(ancestor)) {
    if (existsSync(ancestor) && lstatSync(ancestor).isSymbolicLink()) throw new Error(`Linked report root: ${ancestor}`);
    if (dirname(ancestor) === ancestor) break;
  }
  for (const part of path.split(sep)) {
    current = join(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new Error(`Linked report path: ${current}`);
  }
}
function files(directory) {
  const result = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Linked report artifact: ${path}`);
    if (entry.isDirectory()) result.push(...files(path));
    else if (entry.isFile()) result.push(path);
    else throw new Error(`Unsupported report artifact: ${path}`);
  }
  return result;
}

function directorySize(directory, onFile) {
  let bytes = 0;
  let unreadable = false;
  const visit = directory => {
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); }
    catch (error) { if (error.code !== 'ENOENT') unreadable = true; return; }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) { unreadable = true; continue; }
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) {
        try {
          const stat = lstatSync(path);
          if (!stat.isFile()) { unreadable = true; continue; }
          bytes += stat.size;
          onFile?.(path, stat.size);
        }
        catch (error) { if (error.code !== 'ENOENT') unreadable = true; }
      } else unreadable = true;
    }
  };
  visit(directory);
  return { bytes, unreadable };
}
function readRun(root, id) {
  if (typeof id !== 'string' || !idPattern.test(id)) return null;
  const dir = join(root, 'runs', id);
  try {
    inside(root, join(dir, 'run.json'));
    const source = readFileSync(join(dir, 'run.json'));
    const data = JSON.parse(source.toString('utf8'));
    if (data.managedBy !== marker || data.id !== id || !Number.isFinite(data.started)) return null;
    if (data.selection !== undefined && (!Array.isArray(data.selection) || data.selection.some(title => typeof title !== 'string'))) return null;
    if (data.name !== undefined && typeof data.name !== 'string') return null;
    if (data.sections !== undefined && (!Array.isArray(data.sections) || data.sections.some(section => typeof section !== 'string'))) return null;
    if (data.tests !== undefined && (!Array.isArray(data.tests) || data.tests.some(test =>
      !test || typeof test.id !== 'string' || typeof test.title !== 'string' || typeof test.status !== 'string' ||
      !Array.isArray(test.attachments) || test.attachments.some(attachment => typeof attachment?.name !== 'string' || typeof attachment.path !== 'string') ||
      (test.failedTraces !== undefined && (!Array.isArray(test.failedTraces) || test.failedTraces.some(trace => !safeStoragePath(trace?.path, 'results/') || !Number.isSafeInteger(trace.retry) || trace.retry < 0))) ||
      (test.errors !== undefined && (!Array.isArray(test.errors) || test.errors.some(error => typeof error !== 'string')))))) return null;
    return { ...data, dir, pinned: existsSync(join(dir, '.keep')), [manifestRevision]: hash(source) };
  } catch { return null; /* Unknown/damaged metadata is never a deletion target. */ }
}
function runs(root) {
  const directory = join(root, 'runs');
  if (!existsSync(directory)) return [];
  inside(root, directory);
  const result = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !idPattern.test(entry.name)) continue;
    const item = readRun(root, entry.name);
    if (item) result.push(item);
  }
  return result.sort((a, b) => b.started - a.started || b.id.localeCompare(a.id));
}

export async function acquireLock(root) {
  mkdirSync(root, { recursive: true });
  const lock = join(root, '.active.json');
  inside(root, lock);
  // The OS releases this local mutex on process death; no stale-file takeover race.
  const key = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root);
  const port = 40000 + parseInt(hash(key).slice(0, 8), 16) % 20000;
  const server = createServer(socket => socket.destroy());
  await new Promise((accept, reject) => {
    server.once('error', error => reject(new Error(`Report run is active or mutex port ${port} is unavailable: ${error.message}`)));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, accept);
  });
  server.unref();
  const token = randomUUID();
  const temporary = join(root, `.lock-${token}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify({ pid: process.pid, token, port, context: executionContext }), { flag: 'wx' });
    try { linkSync(temporary, lock); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let previous;
      try { previous = JSON.parse(readFileSync(lock, 'utf8')); } catch { /* Unknown owner must be inspected manually. */ }
      if (previous?.context !== executionContext) throw new Error('Shared report lock has an unknown/foreign owner; inspect .active.json before removing it.');
      // TCP ownership excludes every live writer in this execution context.
      rmSync(lock);
      linkSync(temporary, lock);
    }
  } catch (error) { server.close(); throw error; }
  finally { rmSync(temporary, { force: true }); }
  return async () => {
    if (existsSync(lock)) {
      const owner = JSON.parse(readFileSync(lock, 'utf8'));
      if (owner.token === token) rmSync(lock);
    }
    if (server.listening) await new Promise(accept => server.close(accept));
  };
}

export function recoverRuns(root) {
  for (const item of runs(root)) {
    if (item.status !== 'running') continue;
    const { dir, pinned, ...data } = item;
    save(join(dir, 'run.json'), { ...data, status: 'interrupted', ended: Date.now(), reportReady: false,
      ...(data.tests ? { tests: data.tests.map(test => test.status === 'running' ? { ...test, status: 'interrupted' } : test) } : {}) });
  }
}

async function validateHtml(dir) {
  const html = readFileSync(join(dir, 'html', 'index.html'), 'utf8');
  const payload = html.match(/<template id="playwrightReportBase64">data:application\/zip;base64,([A-Za-z0-9+/=]+)<\/template>\s*$/);
  if (!payload) throw new Error('HTML report is incomplete; raw results preserved.');
  const zip = await new Promise((accept, reject) => yauzl.fromBuffer(Buffer.from(payload[1], 'base64'), { lazyEntries: true }, (error, archive) => error ? reject(error) : accept(archive)));
  const entries = new Map();
  await new Promise((accept, reject) => {
    zip.on('error', reject);
    zip.on('end', accept);
    zip.on('entry', entry => zip.openReadStream(entry, (error, stream) => {
      if (error) return reject(error);
      const chunks = [];
      stream.on('error', reject);
      stream.on('data', chunk => chunks.push(chunk));
      stream.on('end', () => {
        try { entries.set(entry.fileName, JSON.parse(Buffer.concat(chunks).toString('utf8'))); zip.readEntry(); }
        catch (error) { reject(error); }
      });
    }));
    zip.readEntry();
  });
  const report = entries.get('report.json');
  if (!Array.isArray(report?.files) || report.files.some(file => !entries.has(`${file.fileId}.json`))) throw new Error('HTML report payload is incomplete; raw results preserved.');
  return entries;
}

export async function archiveResults(dir, output, attachments) {
  inside(dir, output);
  if (!existsSync(join(dir, 'html', 'index.html'))) throw new Error('HTML report is missing; raw results preserved.');
  await validateHtml(dir);
  const sources = existsSync(output) ? files(output) : [];
  const attached = new Set();
  for (const source of new Set(attachments)) {
    const bytes = readFileSync(source);
    // Playwright 1.64 HTML reporter names file attachments by SHA-1 + extension.
    const target = join(dir, 'html', 'data', hash(bytes, 'sha1') + extname(source));
    inside(dir, target);
    if (hash(readFileSync(target)) !== hash(bytes)) throw new Error(`HTML attachment verification failed: ${target}`);
    attached.add(resolve(source));
  }
  for (const source of sources) {
    if (attached.has(resolve(source))) continue;
    const target = join(dir, 'html', 'extra', relative(output, source));
    inside(dir, target);
    mkdirSync(resolve(target, '..'), { recursive: true });
    copyFileSync(source, target);
    if (hash(readFileSync(source)) !== hash(readFileSync(target))) throw new Error(`Extra artifact verification failed: ${target}`);
  }
  if (existsSync(output)) {
    inside(dir, output);
    files(output);
    rmSync(output, { recursive: true });
  }
}

export function getSettings(root) {
  const file = join(root, 'settings.json');
  inside(root, file);
  return existsSync(file) ? validateSettings(JSON.parse(readFileSync(file, 'utf8'))) : { ...defaultSettings };
}

function validateSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== Object.keys(defaultSettings).length) throw new Error('Неверный формат настроек.');
  for (const [key, fallback] of Object.entries(defaultSettings)) {
    if (typeof fallback === 'boolean') {
      if (typeof value[key] !== 'boolean') throw new Error(`Неверное значение ${key}.`);
    } else if (!Number.isSafeInteger(value[key]) || value[key] < 0) throw new Error(`Значение ${key} должно быть целым числом от нуля.`);
  }
  return { ...value };
}

export function updateSettings(root, settings) {
  const value = validateSettings(settings);
  const file = join(root, 'settings.json');
  inside(root, file);
  save(file, value);
  return value;
}

export function planHistory(root, overrides = {}) {
  const { now = Date.now(), ...custom } = overrides;
  const settings = { ...getSettings(root), ...custom };
  const { maxRuns, maxBytes, passedDays, failedDays, keepBase, protectLatest } = settings;
  const history = runs(root);
  const protectedIds = new Set([...(protectLatest ? [history[0]?.id] : []), ...history.filter(r => r.kind === 'base').slice(0, keepBase).map(r => r.id)]);
  const measured = history.map((item, index) => {
    const { bytes, unreadable } = directorySize(item.dir);
    const protectedRun = protectedIds.has(item.id) || item.pinned || item.status === 'running' || unreadable;
    return { ...item, index, bytes, protectedRun };
  });
  const removed = new Set();
  for (const item of measured) {
    const days = item.status === 'passed' ? passedDays : failedDays;
    if (!item.protectedRun && ((maxRuns > 0 && item.index >= maxRuns) || (days > 0 && now - item.started > days * day))) removed.add(item.id);
  }
  let bytes = measured.filter(r => !removed.has(r.id)).reduce((sum, r) => sum + r.bytes, 0);
  for (const item of [...measured].reverse()) {
    if (maxBytes === 0 || bytes <= maxBytes) break;
    if (item.protectedRun || removed.has(item.id)) continue;
    removed.add(item.id);
    bytes -= item.bytes;
  }
  return { removed: [...removed], bytes, overBudget: maxBytes > 0 && bytes > maxBytes };
}

export function deleteRuns(root, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 10000 || ids.some(id => typeof id !== 'string')) throw new Error('Не выбраны прогоны.');
  const history = runs(root);
  const selected = [...new Set(ids)].map(id => {
    const item = history.find(r => r.id === id);
    if (!item) throw new Error(`Прогон не найден: ${id}`);
    if (item.pinned || item.status === 'running') throw new Error('Закреплённый или выполняющийся прогон удалить нельзя.');
    inside(root, item.dir);
    files(item.dir);
    return item;
  });
  for (const item of selected) rmSync(item.dir, { recursive: true });
}

export function pruneHistory(root, overrides) {
  const plan = planHistory(root, overrides);
  if (plan.removed.length) deleteRuns(root, plan.removed);
  return plan;
}

export function historyState(root) {
  const history = runs(root).map(item => {
    const measuredFiles = new Map();
    const size = directorySize(item.dir, (file, size) => measuredFiles.set(file, size));
    return runState(item, { ...size, files: measuredFiles });
  });
  return stateFromRuns(root, history);
}

export async function historyStateAsync(root) {
  const history = runs(root);
  const measurements = await measureDirectories(history);
  return stateFromRuns(root, history.map((item, index) => runState(item, measurements[index])));
}

async function measureDirectories(history) {
  const sameDirectory = (expected, actual) => actual.isDirectory() && expected.dev === actual.dev && expected.ino === actual.ino;
  const measurements = history.map(() => ({ bytes: 0, unreadable: false, files: new Map() }));
  const pending = [];
  for (const [index, item] of history.entries()) {
    const measurement = measurements[index];
    const directories = [{ path: item.dir }];
    while (directories.length) {
      const directory = directories.pop();
      let entries;
      try {
        if (directory.parent && !sameDirectory(directory.parent.stat, await fs.lstat(directory.parent.path))) {
          measurement.unreadable = true;
          continue;
        }
        directory.stat = await fs.lstat(directory.path);
        if (!directory.stat.isDirectory()) { measurement.unreadable = true; continue; }
        entries = await fs.readdir(directory.path, { withFileTypes: true });
        if (!sameDirectory(directory.stat, await fs.lstat(directory.path))) { measurement.unreadable = true; continue; }
      }
      catch (error) { if (error.code !== 'ENOENT') measurement.unreadable = true; continue; }
      for (const entry of entries) {
        const file = join(directory.path, entry.name);
        if (entry.isSymbolicLink()) measurement.unreadable = true;
        else if (entry.isDirectory()) directories.push({ path: file, parent: directory });
        else if (entry.isFile()) pending.push({ file, directory, measurement });
        else measurement.unreadable = true;
      }
    }
  }
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(8, pending.length) }, async () => {
    while (cursor < pending.length) {
      const { file, directory, measurement } = pending[cursor++];
      try {
        if (!sameDirectory(directory.stat, await fs.lstat(directory.path))) { measurement.unreadable = true; continue; }
        const stat = await fs.lstat(file);
        if (!stat.isFile()) { measurement.unreadable = true; continue; }
        if (!sameDirectory(directory.stat, await fs.lstat(directory.path))) { measurement.unreadable = true; continue; }
        measurement.bytes += stat.size;
        measurement.files.set(file, stat.size);
      } catch (error) { if (error.code !== 'ENOENT') measurement.unreadable = true; }
    }
  }));
  return measurements;
}

function safeStoragePath(path, prefix, hidden = true) {
  return typeof path === 'string' && path.startsWith(prefix) && !/[\\:\0]/.test(path) &&
    path.split('/').every(part => part && part !== '.' && part !== '..' && (hidden || !part.startsWith('.')));
}
function failedTraces(run) {
  return (run.tests || []).flatMap(test => {
    const traces = test.failedTraces || (['failed', 'timedout', 'interrupted'].includes(test.status)
      ? test.attachments.filter(file => file.name === 'trace').map(file => ({ path: file.path, retry: test.retry || 0 })) : []);
    return traces.filter(trace => safeStoragePath(trace.path, 'results/') && trace.path.endsWith('.zip'))
      .map(trace => ({ ...trace, title: test.title, project: test.project || '' }));
  });
}
function validStorage(storage) {
  const count = value => Number.isSafeInteger(value) && value >= 0;
  if (!storage || storage.version !== storageVersion || !count(storage.payloadBytes) || !count(storage.payloadFiles) ||
      !count(storage.rawFiles) || storage.rawFiles > storage.payloadFiles || !count(storage.measuredAt) || typeof storage.unreadable !== 'boolean') return false;
  for (const [key, prefix, hidden] of [['artifacts', 'results/', false], ['downloads', 'html/extra/', true]]) {
    const entries = storage[key];
    if (!Array.isArray(entries) || entries.length > storage.payloadFiles ||
        entries.some(entry => !entry || !safeStoragePath(entry.path, prefix, hidden) || !count(entry.bytes)) ||
        new Set(entries.map(entry => entry.path)).size !== entries.length ||
        entries.reduce((sum, entry) => sum + entry.bytes, 0) > storage.payloadBytes) return false;
  }
  return storage.artifacts.length <= storage.rawFiles &&
    !storage.downloads.some(entry => entry.path === 'html/extra/.last-run.json') &&
    Array.isArray(storage.attachments) && storage.attachments.length <= storage.rawFiles &&
    storage.attachments.every(path => safeStoragePath(path, 'results/')) && new Set(storage.attachments).size === storage.attachments.length;
}
function storageFromFiles(item, { unreadable, files: measuredFiles }, measuredAt) {
  let payloadBytes = 0;
  let payloadFiles = 0;
  let rawFiles = 0;
  const artifacts = [];
  const downloads = [];
  const attachmentFiles = new Set((item.tests || []).flatMap(test => test.attachments.map(attachment => attachment.path)));
  const attachments = [];
  for (const [file, bytes] of measuredFiles) {
    const path = relative(item.dir, file).split(sep).join('/');
    if (path === 'run.json' || path === '.keep') continue;
    payloadBytes += bytes;
    payloadFiles++;
    if (path.startsWith('results/')) {
      rawFiles++;
      if (safeStoragePath(path, 'results/', false)) artifacts.push({ path, bytes });
      if (attachmentFiles.has(path)) attachments.push(path);
    }
    if (safeStoragePath(path, 'html/extra/') && path !== 'html/extra/.last-run.json') downloads.push({ path, bytes });
  }
  for (const entries of [artifacts, downloads]) entries.sort((a, b) => a.path.localeCompare(b.path));
  return { version: storageVersion, payloadBytes, payloadFiles, rawFiles, unreadable, measuredAt, artifacts, downloads, attachments: attachments.sort() };
}
function runState(item, measurement) {
  const storage = storageFromFiles(item, measurement, validStorage(item.storage) ? item.storage.measuredAt : null);
  return runFromStorage(item, storage, { bytes: measurement.bytes, fileCount: measurement.files.size, unreadable: measurement.unreadable });
}
function runFromStorage(item, storage, size) {
  const artifacts = (storage?.artifacts || []).filter(entry => !entry.path.endsWith('.tmp')).map(entry => {
    const name = entry.path.slice('results/'.length);
    const url = `/runs/${item.id}/artifacts/${name.split('/').map(encodeURIComponent).join('/')}`;
    return { name, bytes: entry.bytes, url,
      ...(name.split('/').at(-1) === 'trace.zip' ? { traceUrl: `/trace/index.html?trace=${encodeURIComponent(url)}` } : {}) };
  });
  const downloads = (storage?.downloads || []).map(entry => {
    const name = entry.path.slice('html/extra/'.length);
    return { name, bytes: entry.bytes, url: `/runs/${item.id}/html/extra/${name.split('/').map(encodeURIComponent).join('/')}` };
  });
  const presentAttachments = storage ? new Set(storage.attachments) : null;
  const tests = item.tests?.map((test, testIndex) => ({ ...test,
    attachments: test.attachments.flatMap((attachment, index) => safeStoragePath(attachment.path, 'results/') && (!presentAttachments || presentAttachments.has(attachment.path))
      ? [{ ...attachment, url: `/runs/${item.id}/attachments/${testIndex}/${index}` }] : []),
  }));
  const { dir, storage: savedStorage, [manifestRevision]: revision, ...data } = item;
  const includeSkipped = ['interrupted', 'skipped'].includes(item.status)
    ? `#?q=${encodeURIComponent('s:passed s:failed s:flaky s:skipped')}` : '';
  const reportReady = item.status !== 'running' && item.reportReady !== false && existsSync(join(dir, 'html', 'index.html'));
  return { ...data, tests, ...size, downloads, artifacts, storageMeasuredAt: storage?.measuredAt ?? null,
    diagnosticsUrl: item.status !== 'running' && item.tests?.some(test => ['failed', 'timedout', 'interrupted'].includes(test.status)) ? `/api/run-diagnostics?id=${item.id}` : null,
    failedTraceArchiveUrl: item.status !== 'running' && failedTraces(item).some(trace => reportReady || !storage || storage.artifacts.some(file => file.path === trace.path))
      ? `/runs/${item.id}/failed-traces.zip` : null,
    reportArchiveUrl: reportReady ? `/runs/${item.id}/report.zip` : null,
    artifactArchiveUrl: artifacts.length && !size.unreadable ? `/runs/${item.id}/artifacts.zip` : null,
    rawArchiveUrl: item.status !== 'running' && !reportReady && storage?.payloadFiles && !size.unreadable ? `/runs/${item.id}/archive.zip` : null,
    reportUrl: reportReady ? `/runs/${item.id}/html/index.html${includeSkipped}` : null };
}

export function readHistory(root, liveMeasurements = new Map()) {
  return stateFromRuns(root, runs(root).map(item => {
    const live = liveMeasurements.get(item.id);
    const storage = live?.id === item.id && validStorage(live.storage)
      && (live.sourceRevision === item[manifestRevision] || (live.status === 'running' && item.status === 'running')) ? live.storage
      : item.status !== 'running' && validStorage(item.storage) ? item.storage : null;
    let bytes = storage?.payloadBytes ?? null;
    let fileCount = storage?.payloadFiles ?? null;
    let unreadable = storage?.unreadable ?? false;
    for (const name of ['run.json', '.keep']) {
      try {
        const stat = lstatSync(join(item.dir, name));
        if (!stat.isFile()) { unreadable = true; continue; }
        if (storage) { bytes += stat.size; fileCount++; }
      } catch (error) { if (error.code !== 'ENOENT') unreadable = true; }
    }
    return runFromStorage(item, storage, { bytes, fileCount, unreadable });
  }));
}

export async function measureRunStorage(root, id) {
  const item = readRun(root, id);
  if (!item) throw Object.assign(new Error(`Unknown report: ${id}`), { statusCode: 404 });
  const [measurement] = await measureDirectories([item]);
  return { id, status: item.status, sourceRevision: item[manifestRevision], storage: storageFromFiles(item, measurement, Date.now()) };
}

// Caller holds acquireLock(root), including the revision check and atomic manifest write.
export function saveRunStorage(root, measured) {
  if (!measured || typeof measured.id !== 'string' || !validStorage(measured.storage)) return false;
  const item = readRun(root, measured.id);
  if (!item || item.status === 'running' || item[manifestRevision] !== measured.sourceRevision) return false;
  const { dir, pinned, [manifestRevision]: revision, ...data } = item;
  save(join(dir, 'run.json'), { ...data, storage: measured.storage });
  return true;
}

function stateFromRuns(root, history) {
  const savedBytes = history.filter(item => item.status !== 'running').reduce((sum, item) => sum + (item.bytes ?? 0), 0);
  const temporaryBytes = history.filter(item => item.status === 'running').reduce((sum, item) => sum + (item.bytes ?? 0), 0);
  const unknownRuns = history.filter(item => item.bytes === null).length;
  const unreadable = history.some(item => item.unreadable);
  return { settings: getSettings(root), runs: history, bytes: savedBytes + temporaryBytes, savedBytes, temporaryBytes,
    fileCount: history.reduce((sum, item) => sum + (item.fileCount ?? 0), 0), unknownRuns, storageComplete: !unknownRuns && !unreadable, unreadable };
}

export async function createArtifactArchive(root, id, archiveType = 'artifacts') {
  if (archiveType === 'archive') {
    const run = readRun(root, id);
    if (!run) throw Object.assign(new Error('Запуск не найден.'), { statusCode: 404 });
    if (run.status === 'running') throw Object.assign(new Error('Прогон ещё выполняется.'), { statusCode: 409 });
    inside(root, run.dir);
    const zip = new yazl.ZipFile();
    zip.on('error', error => zip.outputStream.destroy(error));
    for (const file of files(run.dir)) zip.addFile(file, relative(run.dir, file).split(sep).join('/'));
    zip.end();
    return zip.outputStream;
  }
  const failedOnly = archiveType === 'failed-traces';
  const run = runs(root).find(run => run.id === id);
  const missing = () => Object.assign(new Error('Файлы запуска не найдены.'), { statusCode: 404 });
  if (!run) throw missing();
  if (archiveType !== 'artifacts' && run.status === 'running') throw Object.assign(new Error('Прогон ещё выполняется.'), { statusCode: 409 });
  if (archiveType === 'report' && (run.reportReady === false || !existsSync(join(run.dir, 'html', 'index.html')))) throw missing();
  const directory = join(run.dir, archiveType === 'report' ? 'html' : 'results');
  inside(run.dir, directory);
  let traces = failedOnly ? failedTraces(run) : [];
  if (failedOnly && !traces.length) throw missing();
  const selected = new Set(traces.map(trace => trace.path));
  let sources = (existsSync(directory) ? files(directory) : []).filter(file => {
    const path = relative(directory, file).split(sep).join('/');
    return safeStoragePath(path, '', false) &&
      (!path.endsWith('.tmp') || archiveType === 'report' && path.startsWith('data/')) &&
      (!failedOnly || selected.has(`results/${path}`));
  });
  let archiveNames;
  if (failedOnly && !sources.length && run.reportReady !== false && existsSync(join(run.dir, 'html', 'index.html'))) {
    const entries = await validateHtml(run.dir);
    traces = [];
    sources = [];
    archiveNames = [];
    for (const file of entries.get('report.json').files) {
      for (const test of entries.get(`${file.fileId}.json`).tests || []) {
        if (!['unexpected', 'flaky', 'skipped'].includes(test.outcome)) continue;
        for (const result of test.results || []) {
          if (!['failed', 'timedOut', 'interrupted'].includes(result.status)) continue;
          for (const attachment of result.attachments || []) {
            if (attachment.name !== 'trace' || !/^data\/[a-f0-9]+\.zip$/.test(attachment.path)) continue;
            const source = join(run.dir, 'html', attachment.path);
            inside(join(run.dir, 'html', 'data'), source);
            if (!existsSync(source)) continue;
            const path = `test-${traces.length + 1}/trace.zip`;
            sources.push(source);
            archiveNames.push(path);
            traces.push({ path, title: test.title, project: test.projectName || '', retry: result.retry || 0 });
          }
        }
      }
    }
  } else {
    traces = traces.filter(trace => sources.some(file => relative(run.dir, file).split(sep).join('/') === trace.path))
      .map(trace => ({ ...trace, path: trace.path.slice('results/'.length) }));
    archiveNames = sources.map(file => relative(directory, file).split(sep).join('/'));
  }
  if (!sources.length) throw missing();
  const zip = new yazl.ZipFile();
  zip.on('error', error => zip.outputStream.destroy(error));
  for (const [index, file] of sources.entries()) zip.addFile(file, archiveNames[index], failedOnly ? { compress: false } : {});
  if (failedOnly) zip.addBuffer(Buffer.from(JSON.stringify({ format: 'scada-failed-traces', version: 1, run: id,
    traces })), 'trace-bundle.json', { compress: false });
  zip.end();
  return zip.outputStream;
}

function rawTraceGroups(run, test) {
  if (!/^[a-zA-Z0-9_-]+$/.test(test.id)) return [];
  const directory = join(run.dir, 'results');
  inside(run.dir, directory);
  const groups = new Map();
  for (const file of existsSync(directory) ? files(directory) : []) {
    const name = file.split(sep).at(-1);
    if (!name.startsWith(test.id) || !name.endsWith('.trace')) continue;
    const suffix = name.slice(test.id.length);
    const match = suffix.match(/^(?:-retry(\d+))?(?:-recording\d+|-test)?\.trace$/);
    if (!match) continue;
    const retry = Number(match[1] || 0);
    const key = `${dirname(file)}\0${retry}`;
    if (!groups.has(key)) groups.set(key, { retry, files: [] });
    groups.get(key).files.push(file);
  }
  // Несколько worker-папок одной попытки нельзя безопасно объединять.
  return [...groups.values()].filter(group => [...groups.values()].filter(other => other.retry === group.retry).length === 1).sort((a, b) => a.retry - b.retry);
}

export async function runDiagnostics(root, id) {
  const run = readRun(root, id);
  if (!run) throw Object.assign(new Error('Запуск не найден.'), { statusCode: 404 });
  if (run.status === 'running') throw Object.assign(new Error('Прогон ещё выполняется.'), { statusCode: 409 });
  const tests = (run.tests || []).filter(test => ['failed', 'timedout', 'interrupted'].includes(test.status));
  const htmlTests = new Map();
  if (run.reportReady !== false && existsSync(join(run.dir, 'html', 'index.html')) && tests.length) {
    const entries = await validateHtml(run.dir);
    for (const file of entries.get('report.json').files) {
      for (const test of entries.get(`${file.fileId}.json`).tests || []) htmlTests.set(test.testId, test);
    }
  }
  return { tests: tests.map(test => {
    const traces = [];
    const paths = test.failedTraces || test.attachments.filter(file => file.name === 'trace').map(file => ({ path: file.path, retry: test.retry || 0 }));
    for (const trace of paths) {
      if (!safeStoragePath(trace.path, 'results/')) continue;
      const file = join(run.dir, trace.path);
      inside(run.dir, file);
      if (!existsSync(file)) continue;
      const url = `/runs/${id}/artifacts/${trace.path.slice(8).split('/').map(encodeURIComponent).join('/')}`;
      traces.push({ url, retry: trace.retry, recovered: trace.recovered, recoveryVersion: trace.recoveryVersion });
    }
    if (!traces.length) for (const result of htmlTests.get(test.id)?.results || []) {
      if (!['failed', 'timedOut', 'interrupted'].includes(result.status)) continue;
      for (const attachment of result.attachments || []) {
        if (attachment.name !== 'trace' || !/^data\/[a-f0-9]+\.zip$/.test(attachment.path)) continue;
        const file = join(run.dir, 'html', attachment.path);
        inside(run.dir, file);
        if (existsSync(file)) traces.push({ url: `/runs/${id}/html/${attachment.path}`, retry: result.retry || 0 });
      }
    }
    const ready = new Set(traces.filter(trace => !trace.recovered || trace.recoveryVersion === traceRecoveryVersion).map(trace => trace.retry));
    const recoverable = rawTraceGroups(run, test).filter(group => !ready.has(group.retry)).map(group => group.retry);
    return { id: test.id, title: test.title, status: test.status, traces, recoverable };
  }) };
}

// Caller holds acquireLock(root). Original recordings are never modified.
export async function recoverTestTrace(root, id, testId, retry) {
  const run = readRun(root, id);
  const test = run?.tests?.find(test => test.id === testId);
  if (!test || !Number.isSafeInteger(retry) || retry < 0) throw new Error('Не выбрана попытка теста.');
  if (run.status === 'running' || !['failed', 'timedout', 'interrupted'].includes(test.status)) throw new Error('Этот тест не требует восстановления.');
  const diagnostics = await runDiagnostics(root, id);
  if (!diagnostics.tests.find(item => item.id === testId)?.recoverable.includes(retry)) throw new Error('Записи для восстановления не найдены или неоднозначны.');
  const group = rawTraceGroups(run, test).find(group => group.retry === retry);
  const zip = new yazl.ZipFile();
  zip.on('error', error => zip.outputStream.destroy(error));
  const resources = new Set();
  const referencedFiles = new Set();
  const recordings = [];
  const collect = value => {
    if (!value || typeof value !== 'object') return;
    if (value.type === 'screencast-frame' && typeof value.file === 'string') {
      if (!/^screencast\/[a-zA-Z0-9@_.-]+$/.test(value.file)) throw new Error('Небезопасное имя кадра в записи.');
      referencedFiles.add(value.file);
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === '_file' && typeof child === 'string' && child) {
        if (!/^resources\/[a-zA-Z0-9@_.-]+$/.test(child)) throw new Error('Небезопасное имя ресурса в записи.');
        referencedFiles.add(child);
      } else if ((key === 'sha1' || key === '_sha1') && typeof child === 'string' && child) {
        if (!/^[a-zA-Z0-9@_.-]+$/.test(child) || child === '.' || child === '..') throw new Error('Небезопасное имя ресурса в записи.');
        resources.add(child);
      } else if (child && typeof child === 'object') collect(child);
    }
  };
  for (const file of group.files) {
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    const valid = [];
    let context = false;
    for (const [index, line] of lines.entries()) {
      let event;
      try { event = JSON.parse(line); }
      catch { if (index === lines.length - 1) break; throw new Error('Повреждена середина записи трейса.'); }
      context ||= event.type === 'context-options';
      collect(event);
      valid.push(line);
    }
    if (!context) throw new Error('В записи отсутствует контекст Playwright.');
    recordings.push([file, Buffer.from(`${valid.join('\n')}\n`)]);
    const network = file.replace(/\.trace$/, '.network');
    if (existsSync(network)) {
      const lines = readFileSync(network, 'utf8').trimEnd().split('\n').filter(Boolean);
      const valid = [];
      for (const [index, line] of lines.entries()) {
        let event;
        try { event = JSON.parse(line); }
        catch { if (index === lines.length - 1) break; throw new Error('Повреждена сетевая запись трейса.'); }
        collect(event);
        valid.push(line);
      }
      recordings.push([network, Buffer.from(`${valid.join('\n')}\n`)]);
    }
  }
  for (const [file, bytes] of recordings) zip.addBuffer(bytes, file.split(sep).at(-1));
  const directory = dirname(group.files[0]);
  for (const name of referencedFiles) {
    const file = join(directory, name);
    inside(run.dir, file);
    if (existsSync(file) && lstatSync(file).isFile()) zip.addFile(file, name);
  }
  for (const name of resources) {
    const candidates = [join(directory, 'resources', name), join(directory, 'screencast', name)];
    for (const file of candidates) inside(run.dir, file);
    const file = candidates.find(file => existsSync(file) && lstatSync(file).isFile());
    if (file && !referencedFiles.has(`resources/${name}`)) zip.addFile(file, `resources/${name}`);
  }
  const path = `results/recovered/${testId}-retry${retry}/trace.zip`;
  const target = join(run.dir, path);
  inside(run.dir, target);
  const replacing = existsSync(target);
  if (replacing && !test.failedTraces?.some(trace => trace.path === path && trace.retry === retry && trace.recovered === 'partial')) throw new Error('Файл уже существует и не принадлежит восстановлению этого теста.');
  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  let published = false;
  let committed = false;
  try {
    const written = pipeline(zip.outputStream, createWriteStream(temporary, { flags: 'wx' }));
    zip.end();
    await written;
    renameSync(temporary, target);
    published = true;
    test.failedTraces = [...(test.failedTraces || test.attachments.filter(file => file.name === 'trace').map(file => ({ path: file.path, retry: test.retry || 0 }))).filter(trace => trace.path !== path),
      { path, retry, recovered: 'partial', recoveryVersion: traceRecoveryVersion }];
    const { dir, pinned, storage, [manifestRevision]: revision, ...data } = run;
    save(join(dir, 'run.json'), data);
    committed = true;
  } finally {
    rmSync(temporary, { force: true });
    if (published && !committed && !replacing) rmSync(target, { force: true });
  }
}


export function writeIndex(root) {
  for (const name of ['index.html', 'app.css', 'app.js', 'catalog-ui.mjs', 'run-command.mjs', 'execution-ui.mjs', 'diagnostics-ui.mjs', 'diagnostics-bundle.mjs', 'storage-ui.mjs', 'connection-notice.mjs', 'run-summary.mjs']) {
    const target = join(root, name);
    inside(root, target);
    const source = fileURLToPath(new URL(`./report-ui/${name}`, import.meta.url));
    let content = readFileSync(source);
    if (name === 'index.html') {
      const icons = readFileSync(new URL('./report-ui/status-icons.svg', import.meta.url), 'utf8')
        .replace('<svg ', '<svg aria-hidden="true" style="display:none" ');
      content = Buffer.from(content.toString('utf8').replace('<!-- status-icons -->', icons));
    }
    if (existsSync(target) && readFileSync(target).equals(content)) continue;
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, content);
      renameSync(temporary, target);
    } finally { rmSync(temporary, { force: true }); }
  }
}

export async function startRun(options) {
  const release = await acquireLock(options.root);
  process.once('exit', release);
  try {
    recoverRuns(options.root);
    mkdirSync(options.runDir, { recursive: true });
    inside(options.root, options.runDir);
    let revision = '';
    try {
      revision = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()) revision += ' + изменения';
    } catch { /* Docker may not include Git. */ }
    save(join(options.runDir, 'run.json'), { managedBy: marker, id: options.runDir.split(sep).at(-1), started: Date.now(), status: 'running', kind: options.kind, revision });
    writeIndex(options.root);
  } catch (error) { await release(); throw error; }
}

export function isFullBase(tests, configFile) {
  tests = tests.filter(t => !t.tags.some(tag => tag.replace(/^@/, '') === 'bootstrap'));
  if (!tests.length || tests.some(t => !t.tags.some(tag => tag.replace(/^@/, '') === 'base'))) return false;
  const projects = [...new Set(tests.map(t => t.parent?.project?.()?.name || t.projectName).filter(Boolean))];
  const discovery = spawnSync(process.execPath, [require.resolve('@playwright/test/cli'), 'test', '--config', configFile, ...(projects.length ? ['--project', ...projects] : []), '--grep', '@base', '--list', '--reporter=json'], { encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 ** 2 });
  if (discovery.status !== 0) throw new Error('Cannot classify full-base report: test discovery failed.');
  const ids = [];
  const collect = suites => { for (const suite of suites) { for (const spec of suite.specs || []) { if (spec.tags?.some(tag => tag.replace(/^@/, '') === 'base')) for (const item of spec.tests) ids.push(spec.id); } collect(suite.suites || []); } };
  collect(JSON.parse(discovery.stdout).suites);
  return tests.length === ids.length && tests.every(t => ids.includes(t.id));
}

export function runName(tests) {
  return runTitle({ total: tests.length, selection: tests.map(test => test.title) });
}

export function runSections(tests) {
  const cases = JSON.parse(readFileSync(new URL('../docs/cases.json', import.meta.url), 'utf8')).cases;
  const names = new Map(cases.map(item => [item.id, sections[item.section]]));
  return [...new Set(tests.flatMap(test => (test.tags || []).map(tag => names.get(tag.replace(/^@/, ''))).filter(Boolean)))];
}

export function setPinned(root, id, pinned) {
  const history = runs(root);
  const item = id === 'latest' ? history[0] : history.find(r => r.id === id);
  if (!item) throw new Error(`Unknown report: ${id}`);
  const file = join(item.dir, '.keep');
  inside(root, file);
  if (pinned) writeFileSync(file, 'Protected from automatic retention\n');
  else rmSync(file, { force: true });
  return item.id;
}

export default class HistoryReporter {
  constructor(options) { this.options = options; this.attachments = []; this.skipped = 0; this.tests = []; }
  version() { return 'v2'; }
  onConfigure(config) { this.output = config.projects[0].outputDir; this.configFile = config.configFile; }
  onBegin(suite) {
    const tests = suite.allTests();
    this.total = tests.length;
    this.selection = tests.map(t => t.title);
    this.kind = isFullBase(tests, this.configFile) ? 'base' : 'selection';
    this.name = runName(tests);
    this.sections = runSections(tests);
    this.tests = tests.map(test => ({ id: test.id, title: test.title, project: test.parent.project()?.name || '', status: 'notRun', attachments: [] }));
    const manifest = join(this.options.runDir, 'run.json');
    if (existsSync(manifest)) {
      const data = JSON.parse(readFileSync(manifest, 'utf8'));
      save(manifest, { ...data, name: this.name, sections: this.sections, kind: this.kind, total: this.total, selection: this.selection, tests: this.tests });
    }
  }
  saveProgress() {
    const manifest = join(this.options.runDir, 'run.json');
    const data = JSON.parse(readFileSync(manifest, 'utf8'));
    save(manifest, { ...data, tests: this.tests });
  }
  onTestBegin(test, result) {
    const entry = this.tests.find(item => item.id === test.id);
    if (!entry) return;
    Object.assign(entry, { status: 'running', retry: result.retry, duration: 0, errors: [], attachments: [] });
    this.saveProgress();
  }
  onTestEnd(test, result) {
    this.attachments.push(...result.attachments.filter(a => a.path).map(a => a.path));
    if (result.status === 'skipped') this.skipped++;
    const entry = this.tests.find(item => item.id === test.id);
    if (!entry) return;
    const attachments = result.attachments.flatMap(attachment => {
      if (!attachment.path) return [];
      const file = resolve(attachment.path);
      try { inside(join(this.options.runDir, 'results'), file); }
      catch { return []; }
      return [{ name: attachment.name, path: relative(this.options.runDir, file).split(sep).join('/') }];
    });
    const status = result.status === 'failed' && test.expectedStatus === 'failed' ? 'passed'
      : result.status === 'passed' && test.expectedStatus === 'failed' ? 'failed' : result.status.toLowerCase();
    if (['failed', 'timedout', 'interrupted'].includes(status)) {
      entry.failedTraces = [...(entry.failedTraces || []), ...attachments.filter(file => file.name === 'trace').map(file => ({ path: file.path, retry: result.retry }))];
    }
    Object.assign(entry, { status, retry: result.retry, duration: result.duration, errors: (result.errors || []).map(error => stripVTControlCharacters(error.message || error.value || 'Ошибка')), attachments });
    this.saveProgress();
  }
  onEnd(result) {
    this.status = result.status === 'passed' && this.total > 0 && this.skipped === this.total ? 'skipped' : result.status;
    for (const entry of this.tests) if (entry.status === 'running') entry.status = 'interrupted';
    if (this.tests.length) this.saveProgress();
  }
  async onExit() {
    const { root, runDir } = this.options;
    const manifest = join(runDir, 'run.json');
    if (!existsSync(manifest)) return;
    const data = JSON.parse(readFileSync(manifest, 'utf8'));
    try { await archiveResults(runDir, this.output, this.attachments); data.reportReady = true; }
    catch (error) { data.reportReady = false; data.archiveError = error.message; console.error(`[reports] ${error.message}`); }
    const measured = await measureRunStorage(root, data.id);
    save(manifest, { ...data, status: this.status || 'interrupted', ended: Date.now(), total: this.total, kind: this.kind || 'selection', name: this.name, selection: this.selection, storage: measured.storage });
    const result = getSettings(root).autoCleanup ? pruneHistory(root) : { removed: [], ...readHistory(root) };
    console.log(`[reports] ${relative(process.cwd(), runDir)}; removed=${result.removed.length}; ${(result.bytes / 1024 ** 2).toFixed(1)} MiB${result.storageComplete === false ? ' (partial storage count)' : ''}${result.overBudget ? ' \u2014 protected data exceeds budget' : ''}`);
    console.log(`[reports] Open archived report: npx playwright show-report "${relative(process.cwd(), join(runDir, 'html'))}"`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, id] = process.argv.slice(2);
  const root = resolve('reports/history');
  if (!['pin', 'unpin', 'prune'].includes(command)) throw new Error('Use pin <run-id|latest>, unpin <run-id|latest> or prune');
  const release = await acquireLock(root);
  try {
    recoverRuns(root);
    if (command === 'prune') console.log(pruneHistory(root));
    else console.log(`${command}: ${setPinned(root, id, command === 'pin')}`);
  } finally { await release(); }
}
