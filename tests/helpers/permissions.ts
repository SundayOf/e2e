import { expect, type Locator, type Page } from '@playwright/test';
import { resolve } from 'node:path';
import { AdministrationJournal, type AdministrationIds } from './administration-journal';
import { bootstrapData } from './bootstrap-data';
import { permissionScopes, type PermissionScope } from './permission-scope';
import { rememberCreated, requireOwned, saveOwned } from './owned';
import { signInAsAdmin, signOut, waitForIdle } from './scada';

const login = 'rights_operator';
const userName = 'Оператор проверки прав';
const groupName = 'Операторы проверки прав';
const lists = {
  project: { title: 'Проекты', path: '/edit_projects/' },
  user: { title: 'Пользователи', path: '/edit_users/' },
  group: { title: 'Группы', path: '/edit_groups_users/' },
};

export type PermissionState = PermissionScope & { journal: AdministrationJournal; groupName: string };

export function newPermissionState(secondary = false): PermissionState {
  const name = secondary ? 'Операторы просмотра' : groupName;
  const account = secondary ? 'rights_subject' : login;
  expect([bootstrapData.login.toLowerCase(), bootstrapData.admin.login.toLowerCase()]).not.toContain(account);
  expect(bootstrapData.group).not.toBe(name);
  expect(bootstrapData.password, 'Задайте PASSWORD для временного пользователя').not.toBe('');
  return { login: account, groupName: name, password: bootstrapData.password, ids: { project: '', user: '', group: '' },
    journal: new AdministrationJournal(resolve(secondary ? 'reports/state/permissions/secondary' : 'reports/state/permissions'), {
      baseURL: bootstrapData.baseURL, admin: bootstrapData.admin.login,
    }) };
}

async function list(page: Page, kind: keyof AdministrationIds) {
  await waitForIdle(page);
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === lists[kind].path && r.ok());
  await page.locator(`#panel_right [title="${lists[kind].title}"]`).click();
  await (await loaded).finished();
  await waitForIdle(page);
}

async function editRights(form: Locator, rights: string[]) {
  const ids = await form.locator('input[id^="enable_edit_"]').evaluateAll(nodes => nodes.map(node => node.id));
  for (const id of rights) expect(ids).toContain(id);
  const set = async (id: string, checked: boolean) => {
    const input = form.locator(`#${id}`);
    if (await input.isChecked() !== checked) await input.locator('..').locator('span').click();
    await expect(input).toBeChecked({ checked });
  };
  await set('enable_edit_config', true);
  await set('enable_edit_devices', false);
  for (const id of ids) if (!['enable_edit_config', 'enable_edit_devices'].includes(id)) await set(id, rights.includes(id));
  await set('enable_edit_devices', rights.includes('enable_edit_devices'));
  await set('enable_edit_config', rights.includes('enable_edit_config'));
  return form.locator('input[id^="enable_edit_"]').evaluateAll(nodes =>
    Object.fromEntries(nodes.map(node => [node.id, (node as HTMLInputElement).checked])));
}

export async function setPermissionRights(page: Page, state: PermissionState, kind: 'user' | 'group', rights: string[]) {
  await list(page, kind);
  const row = page.locator(`#table_option tr[rec_id="${state.ids[kind]}"]`);
  await requireOwned(page, row);
  await row.locator('td.edit').click();
  const form = page.locator(kind === 'user' ? '#form_edit_user' : '#form_edit_group_users');
  await expect(form).toBeVisible();
  const selected = await editRights(form, rights);
  const path = kind === 'user' ? '/save_user/' : '/save_group_users/';
  const saved = page.waitForResponse(r => new URL(r.url()).pathname.startsWith(path) && r.request().method() === 'POST');
  await form.locator('#form_ok').click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  expect((await response.json()).error).toBeFalsy();
  await expect(form).toBeHidden();
  await list(page, kind);
  await page.locator(`#table_option tr[rec_id="${state.ids[kind]}"] td.edit`).click();
  await expect(form).toBeVisible();
  await expect(form.locator('input[id^="enable_edit_"]')).toHaveCount(Object.keys(selected).length);
  const actual = await form.locator('input[id^="enable_edit_"]').evaluateAll(nodes =>
    Object.fromEntries(nodes.map(node => [node.id, (node as HTMLInputElement).checked])));
  expect(actual).toEqual(selected);
  await form.locator('#form_cancel').click();
  return actual;
}

export async function setPermissionMembership(page: Page, state: PermissionState, enabled: boolean, groupId = state.ids.group) {
  for (const verify of [false, true]) {
    await list(page, 'user');
    await page.locator(`#table_option tr[rec_id="${state.ids.user}"] td.group`).click();
    const form = page.locator('#form_edit_user_on_groups');
    const row = form.locator(`tr[id="${groupId}"]`);
    await requireOwned(page, row, 'id');
    const cell = row.locator('td').first();
    await expect(cell).toBeVisible();
    if (verify) {
      await expect(cell).toHaveClass(enabled ? /\bcheck\b/ : /\buncheck\b/);
      await form.locator('#form_cancel').click();
      return;
    }
    if (await cell.evaluate(node => node.classList.contains('check')) === enabled) {
      await form.locator('#form_cancel').click();
      return;
    }
    await cell.click();
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_user_on_groups/${state.ids.user}/` && r.request().method() === 'POST');
    await form.locator('#form_ok').click();
    const response = await saved;
    expect(response.ok()).toBe(true);
    expect((await response.json()).error).toBeFalsy();
    await expect(form).toBeHidden();
  }
}

export async function setPermissionProjectAccess(page: Page, state: PermissionState, kind: 'user' | 'group', enabled: boolean) {
  const plural = `${kind}s`;
  for (const verify of [false, true]) {
    await list(page, 'project');
    const row = page.locator(`#table_option tr[rec_id="${state.ids.project}"]`);
    if (!enabled && !await row.count()) return;
    await expect(row).toHaveCount(1);
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/edit_project_on_${plural}/` && r.request().method() === 'POST');
    await row.locator(`td.${kind}`).click();
    await (await loaded).finished();
    const form = page.locator(`#form_edit_accept_on_${plural}`);
    const cell = form.locator(`tr[id="${state.ids[kind]}"] td`).first();
    if (!enabled && !await cell.count()) { await form.locator('#form_cancel').click(); return; }
    await expect(cell).toBeVisible();
    if (verify) {
      await expect(cell).toHaveClass(enabled ? /\bcheck\b/ : /\buncheck\b/);
      await form.locator('#form_cancel').click();
      return;
    }
    if (await cell.evaluate(node => node.classList.contains('check')) === enabled) {
      await form.locator('#form_cancel').click();
      return;
    }
    await cell.click();
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_project_on_${plural}/` && r.request().method() === 'POST');
    await form.locator('#form_ok').click();
    const response = await saved;
    expect(response.ok()).toBe(true);
    expect((await response.json()).error).toBeFalsy();
    await expect(form).toBeHidden();
  }
}

export async function cleanupPermissions(page: Page, state: PermissionState) {
  if (!Object.values(state.ids).some(Boolean)) return;
  await page.goto('/');
  if (await page.locator('#logout').isVisible()) await signOut(page);
  await signInAsAdmin(page);
  for (const kind of ['user', 'group'] as const) {
    const id = state.ids[kind];
    if (!id) continue;
    await setPermissionProjectAccess(page, state, kind, false);
    await list(page, kind);
    const row = page.locator(`#table_option tr[rec_id="${id}"]`);
    if (await row.count()) {
      await requireOwned(page, row);
      if (kind === 'user') await expect(row).toHaveAttribute('fl', state.login);
      else await expect(row.getByRole('cell', { name: state.groupName, exact: true })).toHaveCount(1);
      const response = await page.request.post(kind === 'user' ? '/delete_user/' : '/delete_group_users/', {
        data: JSON.stringify({ ids: [id] }), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });
      expect(response.ok()).toBe(true);
      const result = await response.json();
      expect(result.error).toBeFalsy();
      expect(result.ids.map(String)).toEqual([id]);
    }
    await list(page, kind);
    await expect(row).toHaveCount(0);
    state.ids[kind] = '';
    state.journal.write(state.ids);
  }
  state.ids.project = '';
  state.journal.write(state.ids);
}

export async function createPermissionGroup(page: Page, state: PermissionState, enabled?: string[]) {
  state.journal.write(state.ids);
  await list(page, 'group');
  await expect(page.locator('#table_option').getByRole('cell', { name: state.groupName, exact: true }), 'Существующую группу не изменяем').toHaveCount(0);
  await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click();
  const form = page.locator('#form_edit_group_users');
  await form.locator('#name').fill(state.groupName);
  const ids = await form.locator('input[id^="enable_edit_"]').evaluateAll(nodes => nodes.map(node => node.id));
  await editRights(form, enabled ?? ids);
  state.ids.group = await saveOwned(page, '/save_group_users/', 'group_id', () => form.locator('#form_ok').click());
  state.journal.write(state.ids);
  await expect(form).toBeHidden();
  return enabled ?? ids;
}

export async function createPermissionUser(page: Page, state: PermissionState, name = userName) {
  state.journal.write(state.ids);
  await list(page, 'user');
  await expect(page.locator(`#table_option tr[fl="${state.login}"]`), 'Существующего пользователя не изменяем').toHaveCount(0);
  await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click();
  const form = page.locator('#form_edit_user');
  await form.locator('#login').fill(state.login);
  await form.locator('#name').fill(name);
  await form.locator('#password1').fill(state.password);
  await form.locator('#password2').fill(state.password);
  await form.locator('#def_project_id').selectOption(state.ids.project);
  await editRights(form, []);
  if (!await form.locator('#enable_edit').isChecked()) await form.locator('#enable_edit').locator('..').locator('span').click();
  state.ids.user = await saveOwned(page, '/save_user/', 'user_id', () => form.locator('#form_ok').click());
  state.journal.write(state.ids);
  await expect(form).toBeHidden();
}

export async function preparePermissions(page: Page, state: PermissionState) {
  Object.assign(state.ids, state.journal.read());
  for (const kind of ['user', 'group'] as const) if (state.ids[kind]) rememberCreated(page, state.ids[kind]);
  if (Object.values(state.ids).some(Boolean)) await cleanupPermissions(page, state);
  else await signInAsAdmin(page);
  const secondary = newPermissionState(true);
  Object.assign(secondary.ids, secondary.journal.read());
  for (const kind of ['user', 'group'] as const) if (secondary.ids[kind]) rememberCreated(page, secondary.ids[kind]);
  if (Object.values(secondary.ids).some(Boolean)) await cleanupPermissions(page, secondary);
  await list(page, 'project');
  const project = page.locator('#table_option tr[rec_id]').filter({ has: page.getByRole('cell', { name: bootstrapData.project, exact: true }) });
  await expect(project, 'Заранее создайте тестовый проект').toHaveCount(1);
  state.ids.project = (await project.getAttribute('rec_id'))!;
  const rights = await createPermissionGroup(page, state);
  await createPermissionUser(page, state);
  permissionScopes.set(page.context(), state);
  await setPermissionProjectAccess(page, state, 'user', true);
  await setPermissionRights(page, state, 'user', []);
  await setPermissionRights(page, state, 'group', rights);
  await setPermissionMembership(page, state, true);
  await signOut(page);
}
