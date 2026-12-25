import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

import { mockApp } from './fixtures/environment-app.mjs';

test('Подготовка создаёт отсутствующее, восстанавливает права и сохраняет чужие данные', t => {
  mkdirSync('reports', { recursive: true });
  const directory = mkdtempSync(resolve('reports/environment-prepare-check-'));
  const helper = resolve('tests/helpers/environment-prepare.ts').replaceAll('\\', '/');
  const playwright = createRequire(import.meta.url).resolve('@playwright/test').replaceAll('\\', '/');
  t.after(() => {
    const checked = resolve(directory);
    assert.ok(checked.startsWith(resolve('reports') + '\\') || checked.startsWith(resolve('reports') + '/'));
    rmSync(checked, { recursive: true, force: true });
  });
  writeFileSync(resolve(directory, '.env'), 'BASE_URL=http://prepare.test\nADMIN=mock_admin\nADMIN_PASSWORD=fake-admin-password\nUSER=prepared_user\nPASSWORD=fake-user-password\nPROJECT=Проект подготовки\nTEST_GROUP=Группа подготовки\n');
  writeFileSync(resolve(directory, 'playwright.config.ts'), `export default { testDir: '.', testMatch: 'probe.spec.ts', workers: 1, retries: 0, timeout: 20000, expect: { timeout: 1000 }, reporter: 'list', use: { baseURL: 'http://prepare.test', channel: 'chrome', actionTimeout: 5000, launchOptions: { args: ['--window-position=40,20'] } } };`);
  writeFileSync(resolve(directory, 'probe.spec.ts'), `
    import { test, expect } from ${JSON.stringify(playwright)};
    import { prepareEnvironment } from ${JSON.stringify(helper)};
    import { newRecoveryJournal } from ${JSON.stringify(resolve('tests/helpers/recovery.ts').replaceAll('\\', '/'))};
    import { signOut } from ${JSON.stringify(resolve('tests/helpers/scada.ts').replaceAll('\\', '/'))};
    import { readFileSync, writeFileSync } from 'node:fs';
    const mockApp = ${mockApp.toString()};
    const foreign = (state, ids) => JSON.stringify({ objects: state.objects,
      project: state.project.find(row => row.id === ids.foreign), projectObjects: state.projectObjects[ids.foreign],
      user: state.user.find(row => row.id === ids.foreign), group: state.group.find(row => row.id === ids.foreign),
      membership: state.membership[ids.foreign], access: [state.access.user[ids.foreign], state.access.group[ids.foreign]],
      panels: [state.panels.user[ids.foreign], state.panels.group[ids.foreign]] });
    test.beforeEach(async ({ page }) => {
      // APIRequestContext обходит page.route; проводим удаление через тот же HTTP-макет.
      page.request.post = async (url, options) => {
        const response = await page.evaluate(async ({ url, options }) => {
          const result = await fetch(url, { method: 'POST', headers: options.headers, body: options.data });
          return { status: result.status, body: await result.text() };
        }, { url, options });
        return { ok: () => response.status >= 200 && response.status < 300, json: async () => JSON.parse(response.body) };
      };
    });
    for (const mode of ['missing','existing','numeric-project']) test('Подготовка: ' + mode, async ({ page }) => {
      const { state, target, ids, rights } = await mockApp(page, mode);
      const foreign = JSON.stringify({ objects: state.objects, project: state.project[0], user: state.user[0], group: state.group[0], membership: state.membership[ids.foreign], access: [state.access.user[ids.foreign],state.access.group[ids.foreign]], panels: [state.panels.user[ids.foreign],state.panels.group[ids.foreign]] });
      const result = mode === 'missing' ? await prepareEnvironment(page) : await prepareEnvironment(page, target);
      expect(result).toEqual({ project: ids.project, user: ids.user, group: ids.group });
      const user = state.user.find(row=>row.id===ids.user);
      const group = state.group.find(row=>row.id===ids.group);
      for (const right of [...rights, 'select_projects']) { expect(user.flags[right]).toBe(true); expect(group.flags[right]).toBe(true); }
      expect(user.flags.enabled).toBe(true); expect(user.flags.enable_edit).toBe(true);
      expect(user.password).toBe(target.password);
      if (mode !== 'missing') { expect(user.name).toBe('Прежнее имя'); expect(user.defaultProjectId).toBe('0'); expect(user.flags.is_access_code).toBe(true); expect(group.flags.is_access_code).toBe(true); }
      else expect(user.defaultProjectId).toBe(ids.project);
      expect(state.membership[ids.group]).toBe(true);
      for (const kind of ['user','group']) { expect(state.access[kind][ids[kind]]).toBe(true); expect(state.panels[kind][ids.project]).toEqual([true,true]); }
      expect(JSON.stringify({ objects: state.objects, project: state.project[0], user: state.user[0], group: state.group[0], membership: state.membership[ids.foreign], access: [state.access.user[ids.foreign],state.access.group[ids.foreign]], panels: [state.panels.user[ids.foreign],state.panels.group[ids.foreign]] })).toBe(foreign);
      const count = state.writes.length;
      expect(count).toBeGreaterThan(0);
      await prepareEnvironment(page, target);
      expect(state.writes.length).toBe(count);
    });
    for (const duplicate of ['project', 'group', 'user', 'all']) test('Сброс дублей: ' + duplicate, async ({ page }) => {
      const { state, target, ids, rights } = await mockApp(page, 'duplicate-' + duplicate);
      state.project[0].name = target.project + ' 2';
      state.group[0].name = target.group + ' 2';
      state.user[0].name = 'Прежнее имя';
      const before = foreign(state, ids);
      const originalIds = { ...ids };
      const kinds = duplicate === 'all' ? ['project', 'group', 'user'] : [duplicate];
      const old = Object.fromEntries(kinds.map(kind => [kind, state[kind].filter(row => row.id !== ids.foreign).map(row => row.id)]));
      const result = await prepareEnvironment(page, target);
      for (const kind of ['project', 'group', 'user']) {
        expect(state[kind].filter(row => row.id !== ids.foreign).map(row => row.id)).toEqual([result[kind]]);
        if (kinds.includes(kind)) expect(old[kind]).not.toContain(result[kind]);
        else expect(result[kind]).toBe(originalIds[kind]);
      }
      const deleted = state.writes.filter(write => write.path.startsWith('/delete_'));
      expect(deleted).toHaveLength(kinds.length);
      for (const kind of kinds) {
        const path = { project: '/delete_project/', user: '/delete_user/', group: '/delete_group_users/' }[kind];
        expect(deleted.find(write => write.path === path).data.ids.sort()).toEqual(old[kind].sort());
      }
      if (kinds.includes('project')) {
        for (const id of old.project) expect(state.projectObjects[id]).toBeUndefined();
        expect(state.projectObjects[result.project]).toEqual([]);
      }
      expect(foreign(state, ids)).toBe(before);
      for (const kind of ['user', 'group']) {
        expect(state.access[kind][ids[kind]]).toBe(true);
        expect(state.panels[kind][ids.project]).toEqual([true, true]);
        for (const key of rights) expect(state[kind].find(row => row.id === ids[kind]).flags[key]).toBe(true);
      }
      expect(state.membership[ids.group]).toBe(true);
      const count = state.writes.length;
      await prepareEnvironment(page, target);
      expect(state.writes).toHaveLength(count);
    });
    test('Скрытые строки не принимаются за дубли данных', async ({ page }) => {
      const { state, target } = await mockApp(page, 'hidden');
      await prepareEnvironment(page, target);
      expect(state.writes.filter(write => write.path.startsWith('/delete_'))).toEqual([]);
    });
    test('Появившийся после первого чтения проект не создаётся повторно', async ({ page }) => {
      const { state, target, ids } = await mockApp(page, 'late-project');
      await prepareEnvironment(page, target);
      expect(state.project.filter(row => row.name === target.project)).toHaveLength(1);
      expect(state.writes.filter(write => write.path.startsWith('/save_project/'))).toEqual([]);
      expect(state.projectObjects[ids.project]).toEqual(['Тестовая схема']);
    });
    for (const mode of ['delete-failed', 'delete-kept']) test('Неудачное удаление останавливает подготовку: ' + mode, async ({ page }) => {
      const { state, target, ids } = await mockApp(page, mode);
      const before = foreign(state, ids);
      await expect(prepareEnvironment(page, target)).rejects.toThrow();
      expect(state.writes.filter(write => write.path.startsWith('/save_'))).toEqual([]);
      expect(foreign(state, ids)).toBe(before);
      if (mode === 'delete-failed') {
        await signOut(page);
        await prepareEnvironment(page, target);
        expect(state.project.filter(row => row.name === target.project)).toHaveLength(1);
      }
    });
    for (const mode of ['existing', 'numeric-project', 'duplicate-all']) test('Пересоздание: ' + mode, async ({ page }) => {
      const { state, target, ids } = await mockApp(page, mode);
      const before = foreign(state, ids);
      const previous = { ...ids };
      state.project.push({ id: '9'.repeat(32), name: 'Новый проект' });
      state.projectObjects['9'.repeat(32)] = ['Остаток теста'];
      state.user.push({ ...state.user.find(row => row.id === ids.user), id: '8'.repeat(32), login: 'rights_operator' });
      state.group.push({ ...state.group.find(row => row.id === ids.group), id: '7'.repeat(32), name: 'Группа' });
      const journal = newRecoveryJournal();
      const own = '6'.repeat(32), other = '5'.repeat(32);
      journal.confirm(journal.begin('device', [], { projectId: previous.project }), own);
      journal.confirm(journal.begin('device', [], { projectId: previous.foreign }), other);
      journal.begin('tag', [], { projectId: previous.project, parent: own });
      journal.begin('project', [], { name: 'Новый проект' });
      try {
        const fresh = await prepareEnvironment(page, target, { reset: true });
        for (const kind of ['project', 'user', 'group']) expect(fresh[kind]).not.toBe(previous[kind]);
        expect(state.projectObjects[previous.project]).toBeUndefined();
        expect(state.projectObjects['9'.repeat(32)]).toBeUndefined();
        expect(state.projectObjects[fresh.project]).toEqual([]);
        expect(state.user.some(row => row.login === 'rights_operator')).toBe(false);
        expect(state.group.some(row => row.name === 'Группа')).toBe(false);
        expect(foreign(state, ids)).toBe(before);
        expect(journal.read()).toEqual({ pending: [], resources: [{ kind: 'device', id: other, projectId: previous.foreign }] });
        const writes = state.writes.length;
        await prepareEnvironment(page, target);
        expect(state.writes.length).toBe(writes);
      } finally {
        for (const resource of journal.read().resources) journal.forget(resource.kind, resource.id);
        for (const pending of journal.read().pending) journal.cancel(pending.token);
      }
    });
    for (const mode of ['delete-failed', 'delete-kept']) test('Ошибка удаления останавливает пересоздание: ' + mode, async ({ page }) => {
      const { state, target, ids } = await mockApp(page, mode);
      const before = foreign(state, ids);
      await expect(prepareEnvironment(page, target, { reset: true })).rejects.toThrow();
      expect(state.writes.some(write => write.path.startsWith('/save_'))).toBe(false);
      expect(foreign(state, ids)).toBe(before);
    });
    test('Пересоздание не выбирает чужую строку по другой колонке', async ({ page }) => {
      const { state, target, ids } = await mockApp(page, 'existing');
      state.project[0].extra = target.project;
      state.group[0].extra = 'Группа';
      const before = foreign(state, ids);
      await prepareEnvironment(page, target, { reset: true });
      expect(foreign(state, ids)).toBe(before);
      expect(state.writes.filter(write => write.path.startsWith('/delete_')).flatMap(write => write.data.ids)).not.toContain(ids.foreign);
    });
    test('Пересоздание останавливается при совпадающем ID чужой строки', async ({ page }) => {
      const { state, target, ids } = await mockApp(page, 'existing');
      state.project[0].id = ids.project;
      await expect(prepareEnvironment(page, target, { reset: true })).rejects.toThrow();
      expect(state.writes).toEqual([]);
    });
    test('Пересоздание не принимает появившуюся запись за свою', async ({ page }) => {
      const { state, target } = await mockApp(page, 'late-project');
      await expect(prepareEnvironment(page, target, { reset: true })).rejects.toThrow(/появилась новая запись/);
      expect(state.writes).toEqual([]);
    });
    test('Повреждённый журнал останавливает пересоздание до удаления', async ({ page }) => {
      const { state, target } = await mockApp(page, 'existing');
      const journal = newRecoveryJournal();
      const token = journal.begin('device', [], {});
      const before = readFileSync(journal.file);
      writeFileSync(journal.file, '{');
      try {
        await expect(prepareEnvironment(page, target, { reset: true })).rejects.toThrow();
        expect(state.writes).toEqual([]);
      } finally { writeFileSync(journal.file, before); journal.cancel(token); }
    });
    test('Некорректный ID блокирует подготовку до удаления дублей', async ({ page }) => {
      const { state, target, ids } = await mockApp(page, 'duplicate-all');
      state.user.find(row => row.id === ids.user).id = 'invalid';
      await expect(prepareEnvironment(page, target)).rejects.toThrow();
      expect(state.writes).toEqual([]);
    });
    test('Одновременная подготовка в одной папке блокируется', async ({ page }) => {
      const { state, target } = await mockApp(page, 'missing');
      const release = newRecoveryJournal().lock();
      try { await expect(prepareEnvironment(page, target)).rejects.toThrow(/Another test run/); }
      finally { release(); }
      expect(state.writes).toEqual([]);
    });
    for (const kind of ['admin','archive']) test('Защита цели: '+kind, async({page})=>{
      const {state,target}=await mockApp(page,'missing');
      if(kind==='admin')target.login='mock_admin';else target.project='Tank';
      await expect(prepareEnvironment(page,target)).rejects.toThrow(kind==='admin'?/администратора/:/Tank/);expect(state.writes).toEqual([]);
    });
    test('Неверный пароль существующего пользователя не сбрасывается',async({page})=>{
      const {state,target,ids}=await mockApp(page,'wrong-password');
      await expect(prepareEnvironment(page,target)).rejects.toThrow();
      expect(state.writes.length).toBeGreaterThan(0);
      expect(state.user.find(row=>row.id===ids.user).password).toBe('different-password');
      expect(state.writes.filter(write=>write.path.startsWith('/save_user/')).every(write=>!write.data.change_password&&!write.data.password1&&!write.data.password2)).toBe(true);
    });
  `);
  const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
  const args = [cli, 'test', '--config', resolve(directory, 'playwright.config.ts'), '--headed', '--workers=1'];
  const listing = spawnSync(process.execPath, [...args, '--list'], { cwd: directory, encoding: 'utf8', timeout: 30000 });
  assert.ifError(listing.error);
  assert.equal(listing.status, 0, listing.stdout + listing.stderr);
  const result = spawnSync(process.execPath, args, { cwd: directory, encoding: 'utf8', timeout: 120000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
