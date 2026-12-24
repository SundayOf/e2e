import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, statSync, watch } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { acquireLock, createArtifactArchive, deleteRuns, historyStateAsync, inside, planHistory, recoverRuns, recoverTestTrace, runDiagnostics, setPinned, updateSettings, writeIndex } from './report-history.mjs';
import { createTestRunner } from './test-runner.mjs';
import { attachReportUpdates } from './report-updates.mjs';
import { createStorageManager } from './report-storage.mjs';
import { createReportPreview, reportUploadLimit } from './report-preview.mjs';

const viewerRoot = join(dirname(createRequire(import.meta.url).resolve('playwright-core')), 'lib/vite/traceViewer');
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.zip': 'application/zip', '.png': 'image/png', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm' };

async function preview(root) {
  const plan = planHistory(root);
  const state = await historyStateAsync(root);
  const candidates = state.runs.filter(run => plan.removed.includes(run.id));
  const token = createHash('sha256').update(JSON.stringify({ settings: state.settings, ids: candidates.map(run => [run.id, run.bytes, run.pinned]) })).digest('hex');
  return { token, candidates, freedBytes: candidates.reduce((sum, run) => sum + run.bytes, 0), overBudget: plan.overBudget };
}

async function body(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 65536) throw new Error('Слишком большой запрос.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createReportServer({ root = resolve('reports/history'), runner = createTestRunner({ historyRoot: resolve(root) }) } = {}) {
  root = resolve(root);
  mkdirSync(root, { recursive: true });
  writeIndex(root);
  const sessionToken = randomUUID();
  let documents;
  let documentsPending;
  let catalogError;
  let documentsDirty = false;
  let closed = false;
  let updates;
  let storage;
  const reportPreview = createReportPreview();
  async function loadDocumentation() {
    if (documentsPending) return documentsPending;
    documentsPending = (async () => {
      do {
        documentsDirty = false;
        const catalogs = await Promise.all(['user', 'admin'].map(async role => [role, await runner.catalog({ role })]));
        const next = { catalogs: Object.fromEntries(catalogs) };
        const changed = JSON.stringify(next) !== JSON.stringify(documents);
        documents = next;
        catalogError = undefined;
        if (changed && !closed) updates?.documentationChanged(documents);
      } while (documentsDirty && !closed);
      return documents;
    })();
    try { return await documentsPending; }
    catch (error) { catalogError = error.message; throw error; }
    finally { documentsPending = null; }
  }
  async function readState() {
    let state = storage.history();
    if (state.runs.some(run => run.status === 'running')) {
      let release;
      try { release = await acquireLock(root); } catch { /* The writer still owns the history. */ }
      if (release) {
        try { recoverRuns(root); state = storage.history(); }
        finally { await release(); }
      }
    }
    return { ...state, token: sessionToken };
  }
  const server = createServer(async (request, response) => {
    const json = (status, value, headers = {}) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
      response.end(JSON.stringify(value));
    };
    try {
      const host = request.headers.host;
      if (!host || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(`http://${host}`).hostname)) return json(403, { error: 'Недопустимый адрес сервера.' });
      const url = new URL(request.url, `http://${host}`);
      if (request.method === 'GET') {
        if (url.pathname === '/api/bootstrap') {
          await server.historyReady;
          json(200, { catalogs: catalogError ? {} : documents?.catalogs || {}, ...(catalogError ? { catalogError } : {}), state: await updates.state(), runner: runner.state() });
          storage.schedule();
          return;
        }
        if (url.pathname === '/api/storage') {
          json(200, { state: await updates.state(true), job: storage.state() });
          storage.schedule();
          return;
        }
        if (url.pathname === '/api/catalog') {
          if (!documents || catalogError) await loadDocumentation();
          const catalog = await runner.catalog({ role: url.searchParams.get('role') || 'user' });
          if (documents.catalogs[catalog.role]?.version !== catalog.version) {
            documents.catalogs[catalog.role] = catalog;
            updates.documentationChanged(documents);
          }
          const headers = { ETag: `"${catalog.version}"`, 'Cache-Control': 'private, no-cache' };
          if (request.headers['if-none-match'] === headers.ETag) { response.writeHead(304, headers); response.end(); return; }
          return json(200, catalog, headers);
        }
        if (url.pathname === '/api/runner') return json(200, runner.state());
      }
      if (url.pathname === '/api/state' && request.method === 'GET') {
        json(200, await updates.state(true));
        storage.schedule();
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        if (url.pathname === '/api/run-diagnostics' && request.method === 'GET') return json(200, await runDiagnostics(root, url.searchParams.get('id')));
        if (url.pathname === '/api/diagnostics/report') {
          if (request.method !== 'POST') return json(405, { error: 'Метод не поддерживается.' });
          if (request.headers.origin !== `http://${host}` || request.headers['x-report-token'] !== sessionToken || request.headers['content-type'] !== 'application/zip') return json(403, { error: 'Запрос отклонён. Обновите страницу.' });
          const chunks = []; let bytes = 0;
          for await (const chunk of request) {
            bytes += chunk.length;
            if (bytes > reportUploadLimit) return json(413, { error: 'ZIP отчёта больше 256 МиБ.' });
            chunks.push(chunk);
          }
          return json(200, await reportPreview.add(Buffer.concat(chunks)));
        }
        if (request.method !== 'POST') return json(405, { error: 'Метод не поддерживается.' });
        if (request.headers.origin !== `http://${host}` || request.headers['x-report-token'] !== sessionToken || request.headers['content-type'] !== 'application/json') return json(403, { error: 'Запрос отклонён. Обновите страницу.' });
        const data = await body(request);
        if (url.pathname === '/api/run') return json(200, await runner.start(data));
        if (url.pathname === '/api/stop') return json(200, await runner.stop(data));
        if (url.pathname === '/api/storage/recalculate') return json(202, { job: storage.request(true) });
        let release;
        try { release = await acquireLock(root); }
        catch { return json(409, { error: 'История занята другим процессом. Дождитесь завершения прогона.' }); }
        try {
          recoverRuns(root);
          switch (url.pathname) {
            case '/api/recover-trace': await recoverTestTrace(root, data.id, data.testId, data.retry); storage.invalidate(`runs/${data.id}/run.json`); break;
            case '/api/settings': updateSettings(root, data); break;
            case '/api/pin':
              if (typeof data.pinned !== 'boolean' || typeof data.id !== 'string') throw new Error('Не выбран прогон.');
              setPinned(root, data.id, data.pinned); break;
            case '/api/delete': deleteRuns(root, data.ids); break;
            case '/api/cleanup-preview': return json(200, await preview(root));
            case '/api/cleanup': {
              const plan = await preview(root);
              if (data.token !== plan.token) return json(409, { error: 'Список изменился. Повторите просмотр очистки.' });
              if (plan.candidates.length) deleteRuns(root, plan.candidates.map(run => run.id));
              break;
            }
            default: return json(404, { error: 'Действие не найдено.' });
          }
          updates.invalidateHistory();
          json(200, { ok: true });
        } finally { await release(); }
        return;
      }
      if (!['GET', 'HEAD'].includes(request.method)) return json(405, { error: 'Метод не поддерживается.' });
      const archiveRoute = url.pathname.match(/^\/runs\/(\d{8}T\d{9}Z-[a-f0-9]{8})\/(artifacts|failed-traces|report|archive)\.zip$/);
      if (archiveRoute) {
        const stream = await createArtifactArchive(root, archiveRoute[1], archiveRoute[2]);
        stream.on('error', () => response.destroy());
        response.on('close', () => stream.destroy());
        response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${archiveRoute[1]}-${archiveRoute[2]}.zip"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        if (request.method === 'HEAD') { stream.destroy(); response.end(); }
        else stream.pipe(response);
        return;
      }
      let file;
      let fileRoot = root;
      let rawAttachment = false;
      if (['/', '/index.html', '/app.css', '/app.js', '/storage-ui.mjs', '/connection-notice.mjs', '/catalog-ui.mjs', '/run-command.mjs', '/execution-ui.mjs', '/diagnostics-ui.mjs', '/diagnostics-bundle.mjs', '/run-summary.mjs'].includes(url.pathname)) {
        file = join(root, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
      } else {
        const pathname = decodeURIComponent(url.pathname);
        const attachmentRoute = pathname.match(/^\/runs\/(\d{8}T\d{9}Z-[a-f0-9]{8})\/attachments\/\d+\/\d+$/);
        const artifactRoute = pathname.match(/^\/runs\/(\d{8}T\d{9}Z-[a-f0-9]{8})\/artifacts\/(.+)$/);
        if (pathname.startsWith('/trace/')) {
          fileRoot = viewerRoot;
          file = resolve(viewerRoot, pathname.slice('/trace/'.length) || 'index.html');
        } else if (artifactRoute) {
          const run = storage.history().runs.find(run => run.id === artifactRoute[1]);
          const parts = artifactRoute[2].split('/');
          if (!run || parts.some(part => !part || part.startsWith('.'))) return json(404, { error: 'Файл не найден.' });
          file = resolve(root, 'runs', run.id, 'results', artifactRoute[2]);
          inside(join(root, 'runs', run.id, 'results'), file);
          rawAttachment = true;
        } else if (attachmentRoute) {
          const run = storage.history().runs.find(run => run.id === attachmentRoute[1]);
          const attachment = run?.tests?.flatMap(test => test.attachments).find(attachment => attachment.url === pathname);
          if (!attachment) return json(404, { error: 'Файл не найден.' });
          file = resolve(root, 'runs', run.id, attachment.path);
          inside(join(root, 'runs', run.id, 'results'), file);
          rawAttachment = true;
        } else {
          if (!/^\/runs\/\d{8}T\d{9}Z-[a-f0-9]{8}\/html\//.test(pathname)) return json(404, { error: 'Файл не найден.' });
          file = resolve(root, `.${pathname}`);
          inside(join(root, 'runs', pathname.split('/')[2], 'html'), file);
        }
      }
      inside(fileRoot, file);
      if (!existsSync(file) || !statSync(file).isFile()) return json(404, { error: 'Файл не найден.' });
      const headers = { 'Content-Type': types[extname(file)] || 'application/octet-stream', 'Content-Length': statSync(file).size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
      const canonical = relative(root, file).split(sep).join('/');
      if (rawAttachment || /^runs\/[^/]+\/html\/(extra|data)\//i.test(canonical)) headers['Content-Security-Policy'] = 'sandbox';
      if (rawAttachment || /^runs\/[^/]+\/html\/extra\//i.test(canonical)) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(file.split(/[\\/]/).at(-1)).replace(/'/g, '%27')}`;
      response.writeHead(200, headers);
      if (request.method === 'HEAD') response.end();
      else createReadStream(file).on('error', () => response.destroy()).pipe(response);
    } catch (error) {
      if (!response.headersSent) json([404, 409].includes(error.statusCode) ? error.statusCode : 400, { error: error.message });
      else response.destroy();
    }
  });
  storage = createStorageManager({ root, changed: () => updates?.invalidateHistory(),
    progress: job => updates?.storageChanged(job), observed: () => updates?.storageWatching() || false });
  updates = attachReportUpdates(server, { root, runner, token: sessionToken, readState,
    storage: () => storage.state(), historyChanged: name => storage.invalidate(name), storageSubscribed: () => storage.schedule(),
    documentation: async () => catalogError ? { catalogError } : documents });
  server.historyReady = updates.state();
  server.ready = Promise.all([loadDocumentation(), server.historyReady]);
  server.ready.catch(error => { if (!closed) updates.documentationError(error); });
  const watchers = [];
  let documentTimer;
  if (runner.projectRoot) {
    const changed = () => {
      documentsDirty = true;
      clearTimeout(documentTimer);
      documentTimer = setTimeout(() => loadDocumentation().catch(updates.documentationError), 300);
      documentTimer.unref();
    };
    for (const name of ['tests', 'docs']) watchers.push(watch(join(runner.projectRoot, name), { recursive: true }, changed));
    watchers.push(watch(runner.projectRoot, (_event, name) => {
      if (/^(?:\.env|package(?:-lock)?\.json|tsconfig\.json|playwright.*\.config\.(?:ts|js|mjs))$/.test(String(name))) changed();
    }));
    for (const watcher of watchers) watcher.on('error', updates.error);
  }
  server.on('close', () => {
    reportPreview.close();
    closed = true;
    storage.close();
    clearTimeout(documentTimer);
    for (const watcher of watchers) watcher.close();
  });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
  const port = Number(option('--port', '9323'));
  const host = option('--host', '127.0.0.1');
  const root = resolve(option('--root', 'reports/history'));
  // const started = performance.now();
  const server = createReportServer({ root });
  server.on('error', error => { console.error(error.message); process.exitCode = 1; });
  try {
    await server.historyReady;
    server.listen(port, host, () => {
      // console.log(`Подготовка сервера: ${Math.round(performance.now() - started)} мс`);
      console.log(`server: http://127.0.0.1:${server.address().port}`);
    });
    // server.ready.then(() => console.log(`Каталог тестов: готов через ${Math.round(performance.now() - started)} мс`),
    //   error => console.error(`Не удалось загрузить каталог тестов: ${error.message}`));
  } catch (error) {
    console.error(error.message);
    server.close();
    process.exitCode = 1;
  }
}
