import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify, stripVTControlCharacters } from 'node:util';
import { EventEmitter } from 'node:events';
import { acquireLock, inside } from './report-history.mjs';
import { createCatalog } from './test-catalog.mjs';
import { displayCommand, testArguments } from './report-ui/run-command.mjs';

const execute = promisify(execFile);
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function createTestRunner({ projectRoot = repository, cli = resolve(projectRoot, 'node_modules/@playwright/test/cli.js'), historyRoot = resolve(projectRoot, 'reports/history') } = {}) {
  let active = false;
  let processHandle;
  let current = { status: 'idle', output: '', revision: 0 };
  const events = new EventEmitter();
  let revision = 0;
  const changed = () => { current.revision = ++revision; events.emit('change'); };
  const env = () => ({ ...process.env, _SCADA_REPORT_HISTORY_ROOT: historyRoot });

  let discovery;
  async function discoverAll() {
    const args = ['test', '--config', 'playwright.ui.config.ts', '--project', 'user', 'admin', 'permissions', '--list', '--reporter=json'];
    const { stdout } = await execute(process.execPath, [cli, ...args], {
      cwd: projectRoot, env: env(), windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 ** 2,
    });
    const report = JSON.parse(stdout);
    if (report.errors?.length) throw new Error('Не удалось получить список тестов. Проверьте конфигурацию.');
    const tests = [];
    function collect(suites) {
      for (const suite of suites) {
        for (const spec of suite.specs || []) {
          const file = resolve(projectRoot, 'tests', spec.file);
          inside(resolve(projectRoot, 'tests'), file);
          if (!Number.isInteger(spec.line) || spec.line < 1) throw new Error('Неверное расположение теста.');
          const ids = (spec.tags || []).filter(tag => /^case-\d{4}$/.test(tag));
          if (ids.length !== 1) throw new Error(`Нужен один постоянный case ID: ${spec.title}`);
          for (const test of spec.tests) tests.push({ id: ids[0], title: spec.title, file: spec.file,
            location: `${relative(projectRoot, file).replaceAll('\\', '/')}:${spec.line}`, project: test.projectName });
        }
        collect(suite.suites || []);
      }
    }
    collect(report.suites || []);
    return tests;
  }
  async function discover(role, sourceHash) {
    if (discovery?.sourceHash !== sourceHash) {
      const pending = { sourceHash, promise: discoverAll() };
      discovery = pending;
      pending.promise.catch(() => { if (discovery === pending) discovery = undefined; });
    }
    const records = await discovery.promise;
    return records.filter(test => test.project === role || test.project === 'permissions');
  }
  const data = createCatalog({ projectRoot, discover });
  const catalog = ({ role = 'user' } = {}) => data.get(role);

  async function start({ role = 'user', version, ids, headed = true, workers = 1 } = {}) {
    if (active) throw Object.assign(new Error('Прогон уже запускается или выполняется.'), { statusCode: 409 });
    if (typeof version !== 'string' || !version) throw new Error('Сначала обновите каталог.');
    if (typeof headed !== 'boolean' || !Number.isSafeInteger(workers) || workers < 1) throw new Error('Проверьте headed и workers: workers должен быть целым числом от 1.');
    if (!Array.isArray(ids) || !ids.length || ids.length > 4096 || ids.some(id => typeof id !== 'string')) throw new Error('Выберите кейсы.');
    active = true;
    current = { status: 'starting', count: new Set(ids).size, started: Date.now(), output: '' };
    changed();
    try {
      const snapshot = await catalog({ role });
      if (snapshot.version !== version) throw Object.assign(new Error('Каталог изменился. Обновите выбор перед запуском.'), { statusCode: 409 });
      const tests = new Map(snapshot.cases.map(test => [test.id, test]));
      const selected = [...new Set(ids)].map(id => tests.get(id));
      if (selected.some(test => !test)) throw new Error('Список кейсов изменился. Обновите страницу и выберите их заново.');
      const release = await acquireLock(historyRoot);
      await release();
      const args = testArguments(selected, { headed, workers });
      const runId = `${new Date().toISOString().replace(/[-:.]/g, '')}-${randomUUID().slice(0, 8)}`;
      current = { status: 'running', role, headed, workers, runId, count: selected.length,
        command: displayCommand(args), output: '', started: Date.now() };
      const run = current;
      changed();
      const child = spawn(process.execPath, [fileURLToPath(new URL('./playwright-process.mjs', import.meta.url)), cli, ...args], {
        cwd: projectRoot, env: { ...env(), _SCADA_REPORT_RUN_ID: runId },
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      processHandle = child;
      const append = text => {
        run.output = (run.output + stripVTControlCharacters(text)).slice(-65536);
        if (current === run) changed();
      };
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8');
        stream.on('data', append);
      }
      child.once('error', error => { append(error.message); });
      child.once('close', code => {
        run.status = code === 0 ? 'passed' : code === 130 && run.status === 'stopping' ? 'interrupted' : 'failed';
        run.exitCode = code;
        run.ended = Date.now();
        if (current === run) { active = false; processHandle = undefined; changed(); }
      });
      await new Promise((accept, reject) => { child.once('spawn', accept); child.once('error', reject); });
      return { ...current };
    } catch (error) {
      active = false;
      processHandle = undefined;
      current = { status: 'failed', output: error.message };
      changed();
      throw error;
    }
  }

  async function stop({ runId } = {}) {
    if (!active || !processHandle) throw Object.assign(new Error('Запуск не выполняется.'), { statusCode: 409 });
    if (runId !== current.runId) throw Object.assign(new Error('Запуск изменился. Обновите страницу.'), { statusCode: 409 });
    if (current.status === 'stopping') return { ...current };
    const run = current;
    run.status = 'stopping';
    changed();
    try {
      await new Promise((accept, reject) => processHandle.send({ method: 'stop' }, error => error ? reject(error) : accept()));
    } catch (error) {
      if (current === run && active) { run.status = 'running'; changed(); }
      throw error;
    }
    return { ...current };
  }

  return { projectRoot, catalog, start, stop, state: () => ({ ...current }), subscribe(listener) {
    events.on('change', listener);
    return () => events.off('change', listener);
  } };
}
