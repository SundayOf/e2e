import type { Locator, Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { setObjectAccess } from './helpers/access';
import { deleteMenuLink, ensureMenuLink, openMenuEditor } from './helpers/menu';
import { deleteMnemonic, ensureMnemonic } from './helpers/mnemonic';
import { requireOwned, saveOwned } from './helpers/owned';
import { setPermissionRights } from './helpers/permissions';
import { deleteTrend, openProject, openTrendList, projectName, signIn, signInAsAdmin, signOut, waitForIdle } from './helpers/scada';

type Kind = 'mnemonic' | 'main_trend' | 'menu';
test.use({ actionTimeout: 10_000, recoveryKinds: ['mnemonic', 'main_trend', 'menu_item'] });

async function openList(page: Page, kind: Kind) {
  if (kind === 'menu') return openMenuEditor(page);
  if (kind === 'main_trend') return openTrendList(page);
  await waitForIdle(page);
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/edit_mnemonics/' && r.ok());
  await page.locator('#panel_right [title="Мнемосхемы"]').click();
  await (await loaded).finished();
  await waitForIdle(page);
}

async function setAccess(page: Page, row: Locator, type: Kind, kind: 'user' | 'group', allowed: boolean) {
  await openList(page, type);
  await setObjectAccess(page, row, type, kind, allowed);
}

for (const [index, kind] of (['mnemonic', 'main_trend', 'menu'] as const).entries()) {
  const name = kind === 'main_trend' ? 'Доступ к графику' : kind === 'menu' ? 'Доступ к пункту меню' : 'Доступ к схеме';
  test(`${name} через пользователя и группу`, {
    tag: ['@access', '@rights', '@mixed', '@permissions', `@case-${(127 + index).toString().padStart(4, '0')}`],
  }, async ({ page, permissionData, onCleanup }) => {
    test.setTimeout(150_000);
    if (!permissionData) throw new Error('Не создан временный пользователь');
    const targetKind = kind === 'main_trend' ? 'main_trend' : 'mnemonic';
    const title = targetKind === 'mnemonic' ? 'Мнемосхемы' : 'Тренды';
    let objectId = '';
    let menuId = '';
    const objectRow = () => page.locator(`#table_option tr[rec_id="${objectId}"]`);
    const menuRow = () => page.locator(`#panel_main2 #main .devices_tree_title[item_id="${menuId}"]`);
    const enterAdmin = async () => {
      await page.goto('/');
      if (await page.locator('#logout').isVisible()) await signOut(page);
      await signInAsAdmin(page);
      await openProject(page, projectName);
    };
    onCleanup(async () => {
      await enterAdmin();
      if (menuId) {
        await openMenuEditor(page);
        if (await menuRow().count()) await deleteMenuLink(page, menuRow());
        await openMenuEditor(page);
        await expect(menuRow()).toHaveCount(0);
      }
      if (objectId) {
        await openList(page, targetKind);
        if (await objectRow().count()) {
          await requireOwned(page, objectRow());
          await expect(objectRow().getByRole('cell', { name, exact: true })).toHaveCount(1);
          if (targetKind === 'mnemonic') await deleteMnemonic(page, name);
          else await deleteTrend(page, name);
        }
        await openList(page, targetKind);
        await expect(objectRow()).toHaveCount(0);
      }
    });
    await signInAsAdmin(page);
    await openProject(page, projectName);
    if (targetKind === 'mnemonic') await ensureMnemonic(page, name, id => { objectId = id; });
    else {
      await openTrendList(page);
      await expect(page.locator('#table_option').getByRole('cell', { name, exact: true }), 'Существующий тренд не изменяем').toHaveCount(0);
      await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click();
      const form = page.locator('#form_edit_main_trend');
      await form.locator('#name').fill(name);
      objectId = await saveOwned(page, '/save_main_trend/', 'main_trend_id', () => form.locator('#form_ok').click());
    }
    await ensureMenuLink(page, name, name, id => { menuId = id; });
    const route = targetKind === 'mnemonic' ? `/open_mnemonic/${objectId}/` : `/open_main_trend/${objectId}/`;
    const marker = page.locator(targetKind === 'mnemonic' ? '#main > svg#my_svg' : '#main_canvas');
    const link = page.locator('#menu_main').getByText(name, { exact: true });
    const openTarget = async () => {
      const loaded = page.waitForResponse(r => new URL(r.url()).pathname === route);
      await link.click();
      const response = await loaded;
      expect(response.ok()).toBe(true);
      await response.finished();
      await expect(marker).toBeVisible();
    };
    await openTarget();
    if (kind === 'menu') await setAccess(page, objectRow(), targetKind, 'user', true);
    else await setAccess(page, menuRow(), 'menu', 'user', true);
    await setPermissionRights(page, permissionData, 'group', []);
    for (const [personal, group] of [[false, false], [true, false], [true, true], [false, true], [false, false]]) {
      await test.step(`Доступ: пользователь ${personal ? 'включён' : 'выключен'}, группа ${group ? 'включена' : 'выключена'}`, async () => {
        const row = kind === 'menu' ? menuRow() : objectRow();
        await setAccess(page, row, kind, 'user', personal);
        await setAccess(page, row, kind, 'group', group);
        await signOut(page);
        await signIn(page);
        await expect(page.locator('#prjName')).toContainText(projectName);
        await expect(page.locator(`#panel_right [title="${title}"]`)).toBeHidden();
        const allowed = personal || group;
        if (kind === 'menu') {
          if (allowed) { await expect(link).toBeVisible(); await openTarget(); }
          else await expect(link).toBeHidden();
          const target = await page.request.get(`${route}?project_id=${permissionData.ids.project}`, { headers: { 'X-Requested-With': 'XMLHttpRequest' }, maxRedirects: 0 });
          expect(target.ok(), 'ACL пункта меню не отменяет отдельный доступ к схеме').toBe(true);
        } else if (allowed) {
          await expect(link).toBeVisible();
          await openTarget();
        } else {
          const response = await page.request.get(`${route}?project_id=${permissionData.ids.project}`, { headers: { 'X-Requested-With': 'XMLHttpRequest' }, maxRedirects: 0 });
          expect([403, 404], 'Без ACL сервер не должен открывать объект').toContain(response.status());
          await expect(marker).toBeHidden();
        }
        await enterAdmin();
      });
    }
  });
}
