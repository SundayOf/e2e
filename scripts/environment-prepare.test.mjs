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
    const mockApp = ${mockApp.toString()};
    for (const mode of ['missing','existing']) test('Подготовка: ' + mode, async ({ page }) => {
      const { state, target, ids, rights } = await mockApp(page, mode);
      const foreign = JSON.stringify({ objects: state.objects, project: state.project[0], user: state.user[0], group: state.group[0], membership: state.membership[ids.foreign], access: [state.access.user[ids.foreign],state.access.group[ids.foreign]], panels: [state.panels.user[ids.foreign],state.panels.group[ids.foreign]] });
      const result = mode === 'missing' ? await prepareEnvironment(page) : await prepareEnvironment(page, target);
      expect(result).toEqual({ project: ids.project, user: ids.user, group: ids.group });
      const user = state.user.find(row=>row.id===ids.user);
      const group = state.group.find(row=>row.id===ids.group);
      for (const right of [...rights, 'select_projects']) { expect(user.flags[right]).toBe(true); expect(group.flags[right]).toBe(true); }
      expect(user.flags.enabled).toBe(true); expect(user.flags.enable_edit).toBe(true);
      expect(user.password).toBe(target.password);
      if (mode === 'existing') { expect(user.name).toBe('Прежнее имя'); expect(user.defaultProjectId).toBe('0'); expect(user.flags.is_access_code).toBe(true); expect(group.flags.is_access_code).toBe(true); }
      else expect(user.defaultProjectId).toBe(ids.project);
      expect(state.membership[ids.group]).toBe(true);
      for (const kind of ['user','group']) { expect(state.access[kind][ids[kind]]).toBe(true); expect(state.panels[kind][ids.project]).toEqual([true,true]); }
      expect(JSON.stringify({ objects: state.objects, project: state.project[0], user: state.user[0], group: state.group[0], membership: state.membership[ids.foreign], access: [state.access.user[ids.foreign],state.access.group[ids.foreign]], panels: [state.panels.user[ids.foreign],state.panels.group[ids.foreign]] })).toBe(foreign);
      const count = state.writes.length;
      expect(count).toBeGreaterThan(0);
      await prepareEnvironment(page, target);
      expect(state.writes.length).toBe(count);
    });
    test('Дубликаты отклоняются до первой записи', async ({page}) => {
      const {state,target}=await mockApp(page,'duplicate');
      await expect(prepareEnvironment(page,target)).rejects.toThrow(/Нужно не более одного совпадения/);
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
