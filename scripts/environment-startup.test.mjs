import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { mockApp } from './fixtures/environment-app.mjs';
import { RecoveryJournal } from '../tests/helpers/recovery-journal.ts';

const require = createRequire(import.meta.url);
const cli = require.resolve('@playwright/test/cli');
const playwright = require.resolve('@playwright/test').replaceAll('\\', '/');
const setup = fileURLToPath(new URL('./report-setup.mjs', import.meta.url)).replaceAll('\\', '/');

async function run(t, mode, oldSnapshot = false) {
  const root = mkdtempSync(join(tmpdir(), 'prepared-startup-'));
  t.after(() => {
    assert.ok(root.startsWith(join(tmpdir(), 'prepared-startup-')));
    rmSync(root, { recursive: true, force: true });
  });
  let handle;
  const app = await mockApp({ route: async (_, callback) => { handle = callback; } }, 'existing');
  const { state, target, ids } = app;
  for (const kind of ['user', 'group']) {
    const row = state[kind].find(row => row.id === ids[kind]);
    for (const key of Object.keys(row.flags)) row.flags[key] = !['is_access_code', 'change_password'].includes(key);
    state.access[kind][ids[kind]] = true;
    state.panels[kind][ids.project] = [true, true];
  }
  state.membership[ids.group] = true;
  if (['user', 'group', 'project'].includes(mode)) state[mode] = state[mode].filter(row => row.id !== ids[mode]);
  if (mode === 'rights') for (const kind of ['user', 'group']) state[kind].find(row => row.id === ids[kind]).flags.enable_edit_devices = false;
  if (mode === 'password') state.user.find(row => row.id === ids.user).password = 'other';
  const previousProject = '1'.repeat(32);
  if (mode === 'journal-existing') {
    state.project.push({ id: previousProject, name: 'Прежний проект' });
    for (const kind of ['user', 'group']) state.panels[kind][previousProject] = [true, true];
  }
  if (mode === 'journal-missing') state.project = state.project.filter(row => row.id !== ids.project);
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const path = new URL(request.url, 'http://localhost').pathname;
    requests.push(path);
    if (['journal-denied', 'journal-invalid'].includes(mode) && path === '/edit_projects/' && requests.filter(path => path === '/edit_projects/').length === 3) {
      response.writeHead(mode === 'journal-denied' ? 403 : 200); response.end('<input type="password">'); return;
    }
    try {
      await handle({ request: () => ({ url: () => 'http://localhost' + request.url, method: () => request.method, postData: () => Buffer.concat(chunks).toString() }),
        fulfill: async ({ status = 200, contentType, body, json }) => {
          response.writeHead(status, { 'Content-Type': contentType || (json !== undefined ? 'application/json' : 'text/html; charset=utf-8') });
          response.end(json !== undefined ? JSON.stringify(json) : body);
        } });
    } catch (error) { response.writeHead(500); response.end(error.message); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(join(root, '.env'), `BASE_URL=${baseURL}\nADMIN=mock_admin\nADMIN_PASSWORD=fake-admin-password\nUSER=${target.login}\nPASSWORD=${target.password}\nPROJECT=${target.project}\nTEST_GROUP=${target.group}\n`);
  let journal, before;
  if (mode.startsWith('journal-')) {
    journal = new RecoveryJournal(join(root, 'reports/state/resources'), { baseURL, project: target.project, admin: 'mock_admin' });
    for (const [index, kind] of ['tag', 'device', 'file_item', 'options_font', 'user', 'group_users'].entries()) {
      journal.confirm(journal.begin(kind, [], { projectId: previousProject }), String(index + 2).repeat(32));
    }
    journal.confirm(journal.begin('tag', [], { projectId: ids.project }), '8'.repeat(32));
    journal.confirm(journal.begin('tag', [], {}), '9'.repeat(32));
    journal.begin('tag', [], { projectId: previousProject });
    before = journal.read();
  }
  const directory = mode === 'diagnostics' ? 'diagnostics' : 'tests';
  mkdirSync(join(root, directory));
  if (oldSnapshot) {
    mkdirSync(join(root, 'reports/prepared-environment'), { recursive: true });
    writeFileSync(join(root, 'reports/prepared-environment/current.json'), 'invalid-sensitive-old-snapshot');
  }
  writeFileSync(join(root, directory, 'case.spec.ts'), `
    import { test } from ${JSON.stringify(playwright)};
    import { writeFileSync } from 'node:fs';
    test('Проверяем начало тела теста', () => { writeFileSync('body-started', 'yes'); });
  `);
  writeFileSync(join(root, 'playwright.config.ts'), `
    export default { testDir: ${JSON.stringify(directory)}, globalSetup: ${JSON.stringify(setup)},
      reporter: 'list', workers: 1, use: { headless: false, channel: 'chrome', launchOptions: { args: ['--window-position=40,20'] } } };
  `);
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'test', '--headed', '--workers=1'], { cwd: root, timeout: 45000 });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject); child.on('close', status => resolve({ status, stdout, stderr }));
  });
  assert.equal(state.writes.length, 0, 'Проверка не выдаёт права и не создаёт записи');
  assert.ok(!requests.some(path => /^\/edit_(devices|tags|maps|reports|mnemonics|main_trends|cameras|linkers|planners|links|menu|file_tree)\//.test(path)), 'Не читаем содержимое проекта');
  if (oldSnapshot) assert.equal(readFileSync(join(root, 'reports/prepared-environment/current.json'), 'utf8'), 'invalid-sensitive-old-snapshot');
  else assert.equal(existsSync(join(root, 'reports/prepared-environment')), false, 'Не создаём файлы с данными');
  return { ...result, started: existsSync(join(root, 'body-started')), requests, before, after: journal?.read() };
}

test('На новом ПК готовые данные допускают запуск без эталона и локальных журналов', async t => {
  const result = await run(t, 'ready');
  assert.equal(result.status, 0, result.stdout + result.stderr); assert.equal(result.started, true);
});
test('Старый повреждённый снимок не читается и не влияет на запуск', async t => {
  const result = await run(t, 'ready', true);
  assert.equal(result.status, 0, result.stdout + result.stderr); assert.equal(result.started, true);
});
for (const kind of ['project', 'group', 'user', 'rights', 'password']) test('Невыполненное условие блокирует тело теста: ' + kind, async t => {
  const result = await run(t, kind);
  assert.equal(result.status, 1, result.stdout + result.stderr); assert.equal(result.started, false);
  assert.match(result.stdout + result.stderr, /подготов|Подготов/);
});
test('Диагностические конфиги не проверяют окружение', async t => {
  const result = await run(t, 'diagnostics');
  assert.equal(result.status, 0, result.stdout + result.stderr); assert.equal(result.started, true); assert.deepEqual(result.requests, []);
});

test('Пересозданный проект снимает только устаревшие проектные записи и намерения очистки', async t => {
  const result = await run(t, 'journal-recreated');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.started, true);
  assert.deepEqual(result.after.pending, []);
  assert.deepEqual(result.after.resources, result.before.resources.filter((_, index) => index >= 2));
});

for (const mode of ['journal-existing', 'journal-missing', 'journal-denied', 'journal-invalid']) test('Журнал сохраняется без доказанного пересоздания проекта: ' + mode, async t => {
  const result = await run(t, mode);
  const permitted = mode === 'journal-existing';
  assert.equal(result.status, permitted ? 0 : 1, result.stdout + result.stderr);
  assert.equal(result.started, permitted);
  assert.deepEqual(result.after, result.before);
});
