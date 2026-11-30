import type { Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { fileMenu, openFileManager } from './helpers/files';
import { openMenuAddForm } from './helpers/menu';
import { setPermissionRights } from './helpers/permissions';
import { openDeviceTree, openProject, projectName, signIn, signInAsAdmin, signOut } from './helpers/scada';

const config = 'enable_edit_config';
const editors = [
  { id: 112, flag: 'projects', title: 'Проекты', form: '#form_edit_project' },
  { id: 113, flag: 'right', title: 'Пользователи', form: '#form_edit_user' },
  { id: 114, flag: 'menu', title: 'Меню', form: '#form_edit_menu_item' },
  { id: 115, flag: 'devices', title: 'Дерево проекта', form: '#form_edit_device_hub' },
  { id: 116, flag: 'mnemonics', title: 'Мнемосхемы', form: '#form_edit_mnemonic' },
  { id: 117, flag: 'alarms', title: 'Аварии', form: '#form_edit_alarm' },
  { id: 118, flag: 'trends', title: 'Тренды', form: '#form_edit_main_trend' },
  { id: 119, flag: 'reports', title: 'Отчеты', form: '#form_edit_report' },
  { id: 120, flag: 'planners', title: 'Планировщики', form: '#form_edit_planner' },
  { id: 121, flag: 'linkers', title: 'Компоновщики', form: '#form_edit_linker' },
  { id: 122, flag: 'maps', title: 'Карты', form: '#form_edit_map' },
  { id: 123, flag: 'files', title: 'Файловый менеджер', form: '#form_edit_file_item' },
] as const;

async function openEditor(page: Page, editor: typeof editors[number]) {
  if (editor.flag === 'menu') {
    await openMenuAddForm(page);
  } else if (editor.flag === 'devices') {
    await openDeviceTree(page);
    await page.locator('#panel_main2 #main').click({ button: 'right', position: { x: 100, y: 100 } });
    await page.locator('#menu_devices #add_node > button').hover();
    await page.locator('#item_add_device button').click();
  } else if (editor.flag === 'files') {
    await openFileManager(page);
    const menu = await fileMenu(page);
    await menu.locator('#add_file > button').hover();
    await menu.locator('#item_file_add > button').click();
  } else {
    await page.locator(`#panel_right [title="${editor.title}"]`).click();
    await expect(page.locator('#header_main > div:first-child')).toContainText(editor.title);
    await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click();
  }
  const form = page.locator(editor.form);
  await expect(form).toBeVisible();
  if (editor.flag === 'devices') {
    await page.locator('#fade').click({ position: { x: 5, y: 5 } });
    await expect(page.locator('#menu_devices')).not.toHaveClass(/\bshow-menu\b/);
    await expect(form).toBeVisible();
  }
  await form.locator('#form_cancel').click();
  await expect(form).toBeHidden();
}

for (const editor of editors) {
  test(`${editor.title}: личное и групповое право редактора`, {
    tag: ['@access', '@rights', '@mixed', '@permissions', `@case-${editor.id.toString().padStart(4, '0')}`],
  }, async ({ page, permissionData }) => {
    test.setTimeout(120_000);
    if (!permissionData) throw new Error('Не создан временный пользователь');
    const entry = page.locator(`#panel_right [title="${editor.title}"]`);
    await signInAsAdmin(page);
    await setPermissionRights(page, permissionData, 'group', []);
    for (const source of ['none', 'user', 'group', 'revoked'] as const) {
      await test.step(source === 'none' ? 'Без прав редактор недоступен'
        : source === 'user' ? 'Личное право открывает редактор'
        : source === 'group' ? 'Право группы открывает редактор'
        : 'После отзыва обоих разрешений редактор недоступен', async () => {
        if (source !== 'none') {
          await setPermissionRights(page, permissionData, 'user', source === 'user' ? [config, `enable_edit_${editor.flag}`] : []);
          await setPermissionRights(page, permissionData, 'group', source === 'group' ? [config, `enable_edit_${editor.flag}`] : []);
        }
        await signOut(page);
        await signIn(page);
        await openProject(page, projectName);
        if (source === 'none' || source === 'revoked') await expect(entry).toBeHidden();
        else {
          await expect(entry).toBeVisible();
          await openEditor(page, editor);
        }
        await signOut(page);
        await signInAsAdmin(page);
      });
    }
  });
}
