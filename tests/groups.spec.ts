import type { Locator, Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { requireOwned } from './helpers/owned';
import { openTestUsers } from './helpers/access';
import { setPermissionProjectAccess, setPermissionRights } from './helpers/permissions';
import { openProject, projectName, signIn, signInAsAdmin, signOut, waitForIdle } from './helpers/scada';

test.use({ isolatedUser: true });

async function groups(page: Page) {
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/edit_groups_users/' && r.ok());
  await page.locator('#panel_right [title="Группы"]').click();
  await (await loaded).finished();
  await waitForIdle(page);
}

async function properties(form: Locator) {
  return form.locator('input:not(#name), select, textarea').evaluateAll(nodes => nodes.map(node => {
    const input = node as HTMLInputElement;
    return { id: input.id, value: input.type === 'checkbox' ? input.checked : input.value };
  }));
}

test('Переименование группы сохраняет права и участников', {
  tag: ['@base', '@groups', '@case-0205'],
}, async ({ page, permissionData }) => {
  test.setTimeout(300_000);
  if (!permissionData) throw new Error('Не создана временная группа');
  const id = permissionData.ids.group;
  const name = 'Новая группа';
  await signInAsAdmin(page);
  await setPermissionRights(page, permissionData, 'group', ['enable_edit_config', 'enable_edit_maps', 'enable_edit_trends']);
  await setPermissionProjectAccess(page, permissionData, 'group', true);
  await setPermissionProjectAccess(page, permissionData, 'user', false);

  await test.step('Переименовать группу и перечитать её свойства', async () => {
    await groups(page);
    await expect(page.locator('#table_option').getByRole('cell', { name, exact: true }), 'Занятое имя не используем').toHaveCount(0);
    const row = page.locator(`#table_option tr[rec_id="${id}"]`);
    await requireOwned(page, row);
    await row.locator('td.edit').click();
    const form = page.locator('#form_edit_group_users');
    await expect(form).toBeVisible();
    const before = await properties(form);
    await form.locator('#name').fill(name);
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_group_users/${id}/` && r.request().method() === 'POST');
    await form.locator('#form_ok').click();
    const response = await saved;
    expect(response.ok()).toBe(true);
    expect((await response.json()).error).toBeFalsy();
    await expect(form).toBeHidden();
    await groups(page);
    await expect(row.getByRole('cell', { name, exact: true })).toHaveCount(1);
    await row.locator('td.edit').click();
    await expect(form).toBeVisible();
    await expect(form.locator('#name')).toHaveValue(name);
    expect(await properties(form)).toEqual(before);
    await form.locator('#form_cancel').click();
  });

  await test.step('Проверить членство и доступ через переименованную группу', async () => {
    await openTestUsers(page);
    await page.locator(`#table_option tr[rec_id="${permissionData.ids.user}"] td.group`).click();
    const form = page.locator('#form_edit_user_on_groups');
    await expect(form).toBeVisible();
    const group = form.locator(`tr[id="${id}"]`);
    await expect(group.getByRole('cell', { name, exact: true })).toHaveCount(1);
    await expect(group.locator('td').first()).toHaveClass(/\bcheck\b/);
    await form.locator('#form_cancel').click();
    await signOut(page);
    await signIn(page);
    await openProject(page, projectName);
    for (const title of ['Карты', 'Тренды']) await expect(page.locator(`#panel_right [title="${title}"]`)).toBeVisible();
    await expect(page.locator('#panel_right [title="Пользователи"]')).toBeHidden();
  });
});
