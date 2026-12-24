import type { BrowserContext, Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { openTestUsers } from './helpers/access';
import { rememberCreated, requireOwned } from './helpers/owned';
import { cleanupPermissions, createPermissionGroup, createPermissionUser, newPermissionState, setPermissionMembership,
  setPermissionProjectAccess, setPermissionRights } from './helpers/permissions';
import { openProject, projectName, signIn, signInAsAdmin, signOut } from './helpers/scada';
import { replayUiPost } from './helpers/security';

const config = 'enable_edit_config';
const maps = 'enable_edit_maps';
const trends = 'enable_edit_trends';
const users = 'enable_edit_right';
const tags = ['@access', '@rights', '@mixed', '@permissions'];

async function enterUser(page: Page) {
  await signOut(page);
  await signIn(page);
  await openProject(page, projectName);
}

async function enterAdmin(page: Page) {
  await signOut(page);
  await signInAsAdmin(page);
}

async function projectVisible(page: Page, visible: boolean) {
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/select_projects/' && r.ok());
  await page.locator('[title="Выбор проекта"]').click();
  await (await loaded).finished();
  await expect(page.locator('#table_option').getByRole('row', { name: projectName, exact: true })).toHaveCount(visible ? 1 : 0);
}

async function openSubjectEditor(page: Page, id: string) {
  await openTestUsers(page);
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname.startsWith(`/edit_user/${id}/`) && r.ok());
  await page.locator(`#table_option tr[rec_id="${id}"] td.edit`).click();
  await (await loaded).finished();
  const form = page.locator('#form_edit_user');
  await expect(form).toBeVisible();
  return form;
}

test.beforeEach(async ({ page }) => { await signInAsAdmin(page); });

for (const [index, source] of ['user', 'group'].entries()) {
  test(`Отзыв ${source === 'user' ? 'личного права' : 'права группы'} при открытом редакторе пользователя`, {
    tag: [...tags, `@case-${String(104 + index).padStart(4, '0')}`],
  }, async ({ page, browser, permissionData, onCleanup }, info) => {
    test.setTimeout(300_000);
    if (!permissionData) throw new Error('Не создан временный пользователь');
    const kind = source as 'user' | 'group';
    const subject = newPermissionState(true);
    subject.ids.project = permissionData.ids.project;
    onCleanup(async () => { await cleanupPermissions(page, subject); });
    await createPermissionUser(page, subject, 'Пользователь проверки доступа');
    await setPermissionRights(page, permissionData, 'group', source === 'group' ? [config, users] : []);
    await setPermissionRights(page, permissionData, 'user', source === 'user' ? [config, users] : []);
    await enterUser(page);
    const form = await openSubjectEditor(page, subject.ids.user);
    await expect(form.locator('#change_password')).not.toBeChecked();
    const allowedName = 'Пользователь 2';
    await form.locator('#name').fill(allowedName);
    const saved = page.waitForResponse(r => new URL(r.url()).pathname.startsWith(`/save_user/${subject.ids.user}/`) && r.request().method() === 'POST');
    await form.locator('#form_ok').click();
    const positive = await saved;
    expect(positive.ok()).toBe(true);
    expect((await positive.json()).error).toBeFalsy();
    await expect(form).toBeHidden();
    await openSubjectEditor(page, subject.ids.user);
    await expect(form.locator('#name')).toHaveValue(allowedName);
    await form.locator('#name').fill('Изменённый пользователь');
    let adminContext: BrowserContext | undefined;
    onCleanup(async () => { await adminContext?.close(); });
    adminContext = await browser.newContext({ baseURL: page.url(), ignoreHTTPSErrors: true });
    const admin = await adminContext.newPage();
    await signInAsAdmin(admin);
    rememberCreated(admin, permissionData.ids[kind]);
    await setPermissionRights(admin, permissionData, kind, [config]);
    const original = JSON.parse(positive.request().postData()!);
    let response;
    if (await form.isVisible() && await form.locator('#form_ok').isEnabled()) {
      const rejected = page.waitForResponse(r => new URL(r.url()).pathname.startsWith(`/save_user/${subject.ids.user}/`) && r.request().method() === 'POST');
      await form.locator('#form_ok').click();
      response = await rejected;
    } else {
      response = await replayUiPost(page, positive.request(), positive.url(), Buffer.from(JSON.stringify({ ...original, name: 'Изменённый пользователь' })));
    }
    const body = await response.text();
    let error = false;
    try { error = !!JSON.parse(body).error; } catch { /* HTTP 403 may have an HTML body. */ }
    await info.attach('Результат сохранения после отзыва', { body: JSON.stringify({ status: response.status(), error }), contentType: 'application/json' });
    expect(response.status()).toBeLessThan(500);
    expect(response.status() === 403 || error, 'После отзыва права сервер должен отклонить сохранение').toBe(true);
    await admin.locator('#panel_right [title="Пользователи"]').click();
    await admin.locator(`#table_option tr[rec_id="${subject.ids.user}"] td.edit`).click();
    const fresh = admin.locator('#form_edit_user');
    await expect(fresh.locator('#name')).toHaveValue(allowedName);
    await expect(fresh.locator('#enable_edit_right')).not.toBeChecked();
    await fresh.locator('#form_cancel').click();
  });
}

test('Сохранение прав группы', { tag: [...tags, '@case-0106'] }, async ({ page, permissionData }) => {
  if (!permissionData) throw new Error('Не создана временная группа');
  const flags = await setPermissionRights(page, permissionData, 'group', [config, maps, trends]);
  await setPermissionRights(page, permissionData, 'group', Object.keys(flags));
  await setPermissionRights(page, permissionData, 'group', []);
});

test('Личные права сохраняются после выхода из группы', { tag: [...tags, '@case-0107'] }, async ({ page, permissionData }) => {
  if (!permissionData) throw new Error('Не создан временный пользователь');
  await setPermissionRights(page, permissionData, 'user', [config, maps]);
  await setPermissionRights(page, permissionData, 'group', [config, trends]);
  await enterUser(page);
  for (const title of ['Карты', 'Тренды']) await expect(page.locator(`#panel_right [title="${title}"]`)).toBeVisible();
  await enterAdmin(page);
  await setPermissionMembership(page, permissionData, false);
  await enterUser(page);
  await expect(page.locator('#panel_right [title="Карты"]')).toBeVisible();
  await expect(page.locator('#panel_right [title="Тренды"]')).toBeHidden();
});

test('Права двух групп суммируются', { tag: [...tags, '@case-0108'] }, async ({ page, permissionData, onCleanup }) => {
  test.setTimeout(300_000);
  if (!permissionData) throw new Error('Не создан временный пользователь');
  const second = newPermissionState(true);
  second.ids.project = permissionData.ids.project;
  onCleanup(async () => { await cleanupPermissions(page, second); });
  await createPermissionGroup(page, second, [config, trends]);
  await setPermissionRights(page, permissionData, 'group', [config, maps]);
  await setPermissionMembership(page, permissionData, true, second.ids.group);
  await enterUser(page);
  for (const title of ['Карты', 'Тренды']) await expect(page.locator(`#panel_right [title="${title}"]`)).toBeVisible();
  await enterAdmin(page);
  await setPermissionMembership(page, permissionData, false);
  await enterUser(page);
  await expect(page.locator('#panel_right [title="Карты"]')).toBeHidden();
  await expect(page.locator('#panel_right [title="Тренды"]')).toBeVisible();
  await enterAdmin(page);
  await setPermissionMembership(page, permissionData, true);
  await setPermissionMembership(page, permissionData, false, second.ids.group);
  await enterUser(page);
  await expect(page.locator('#panel_right [title="Карты"]')).toBeVisible();
  await expect(page.locator('#panel_right [title="Тренды"]')).toBeHidden();
});

test('Раздел закрывается после отзыва последнего разрешения', { tag: [...tags, '@case-0109'] }, async ({ page, permissionData }) => {
  if (!permissionData) throw new Error('Не создан временный пользователь');
  for (const kind of ['user', 'group'] as const) await setPermissionRights(page, permissionData, kind, [config, maps]);
  await enterUser(page);
  await expect(page.locator('#panel_right [title="Карты"]')).toBeVisible();
  await enterAdmin(page);
  await setPermissionRights(page, permissionData, 'user', []);
  await enterUser(page);
  await expect(page.locator('#panel_right [title="Карты"]')).toBeVisible();
  await enterAdmin(page);
  await setPermissionRights(page, permissionData, 'group', [config]);
  await enterUser(page);
  await expect(page.locator('#panel_right [title="Карты"]')).toBeHidden();
});

test('Доступ к проекту через пользователя и группу', { tag: [...tags, '@case-0110'] }, async ({ page, permissionData }) => {
  if (!permissionData) throw new Error('Не создан временный пользователь');
  await setPermissionProjectAccess(page, permissionData, 'group', true);
  await setPermissionProjectAccess(page, permissionData, 'user', false);
  await enterUser(page);
  await expect(page.locator('#prjName')).toContainText(projectName);
  await enterAdmin(page);
  await setPermissionMembership(page, permissionData, false);
  await signOut(page);
  await signIn(page);
  await projectVisible(page, false);
  await enterAdmin(page);
  await setPermissionProjectAccess(page, permissionData, 'user', true);
  await enterUser(page);
  await expect(page.locator('#prjName')).toContainText(projectName);
});

test('Право редактирования не заменяет доступ к проекту', { tag: [...tags, '@case-0111'] }, async ({ page, permissionData }) => {
  if (!permissionData) throw new Error('Не создан временный пользователь');
  await setPermissionRights(page, permissionData, 'user', [config, maps]);
  await setPermissionMembership(page, permissionData, false);
  await setPermissionProjectAccess(page, permissionData, 'user', false);
  await setPermissionProjectAccess(page, permissionData, 'group', false);
  await signOut(page);
  await signIn(page);
  await projectVisible(page, false);
  await enterAdmin(page);
  await setPermissionProjectAccess(page, permissionData, 'user', true);
  await enterUser(page);
  await expect(page.locator('#panel_right [title="Карты"]')).toBeVisible();
});

test('Удаление группы сохраняет личные права', { tag: [...tags, '@case-0124'] }, async ({ page, permissionData }) => {
  if (!permissionData) throw new Error('Не создан временный пользователь');
  await setPermissionRights(page, permissionData, 'user', [config, maps]);
  await setPermissionRights(page, permissionData, 'group', [config, trends]);
  await enterUser(page);
  for (const title of ['Карты', 'Тренды']) await expect(page.locator(`#panel_right [title="${title}"]`)).toBeVisible();
  await enterAdmin(page);
  const id = permissionData.ids.group;
  await page.locator('#panel_right [title="Группы"]').click();
  const row = page.locator(`#table_option tr[rec_id="${id}"]`);
  await requireOwned(page, row);
  await row.locator('td.delete').click();
  const confirm = page.locator('#my_confirm');
  await expect(confirm).toBeVisible();
  const removed = page.waitForResponse(r => new URL(r.url()).pathname === '/delete_group_users/' && r.request().method() === 'POST');
  await confirm.locator('#btn_ok_confirm').click();
  const response = await removed;
  expect(response.ok()).toBe(true);
  const result = await response.json();
  expect(result.error).toBeFalsy();
  expect(result.ids).toEqual([id]);
  await page.locator('#panel_right [title="Группы"]').click();
  await expect(row).toHaveCount(0);
  permissionData.ids.group = '';
  permissionData.journal.write(permissionData.ids);
  await enterUser(page);
  await expect(page.locator('#panel_right [title="Карты"]')).toBeVisible();
  await expect(page.locator('#panel_right [title="Тренды"]')).toBeHidden();
});
