import type { Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { createFileItem, expandFileFolder, fileNode, openFileEditor, openFileManager, renameFileItem, saveFileText } from './helpers/files';
import { ensureMnemonic, openMnemonicEditor, saveMnemonicEditor } from './helpers/mnemonic';
import { ensureMenuLink } from './helpers/menu';
import { newRecoveryJournal, recoverResources } from './helpers/recovery';
import { openProject, projectName, signIn } from './helpers/scada';

test.use({ actionTimeout: 10_000, recoveryKinds: ['file_item', 'mnemonic', 'menu_item'] });

test('Переименование файла сохраняет оформление схемы', { tag: ['@base', '@files', '@case-0207'] }, async ({ page, browser, onCleanup }, info) => {
  test.setTimeout(300_000);
  let editor: Page | undefined;
  onCleanup(async () => {
    if (info.status !== info.expectedStatus && editor && !editor.isClosed()) {
      const path = info.outputPath('Привязка файла перед очисткой.png');
      await editor.screenshot({ path });
      await info.attach('Привязка файла перед очисткой', { path, contentType: 'image/png' });
    }
    await editor?.close();
    await recoverResources(browser, newRecoveryJournal());
  });
  await signIn(page);
  await openProject(page, projectName);
  const folder = await createFileItem(page, 'Папка', 'folder');
  const file = await createFileItem(page, 'Скрипт.js', 'file', folder);
  const code = "document.head.appendChild(Object.assign(document.createElement('style'), { textContent: '#my_svg { background-color: rgb(17, 34, 51) !important; }' }));";
  await expandFileFolder(page, folder);
  await openFileEditor(page, file);
  await saveFileText(page, file, code);
  const scheme = await ensureMnemonic(page, 'Схема');
  const schemeId = (await scheme.getAttribute('rec_id'))!;
  editor = await openMnemonicEditor(page, 'Схема');
  await editor.locator('#btn_file').click();
  await editor.locator('#form_list_units .buttons .btn_add').filter({ hasText: 'Добавить' }).click();
  await expect(editor.locator('#form_edit_file')).toBeVisible();
  const picker = editor.locator('#form_edit_file .select_tag_tree');
  const box = await picker.boundingBox();
  if (!box) throw new Error('Селектор файла не виден');
  await picker.click({ position: { x: box.width - 6, y: box.height / 2 } });
  const tree = editor.locator('#form_select_file_manager');
  await expect(tree).toBeVisible();
  await tree.locator(`#tree_${folder} > .btn_tree_plus`).click();
  await tree.locator(`#tree_${file} > span`).click();
  await tree.locator('#form_ok').click();
  const form = editor.locator('#form_edit_file');
  await expect(form.locator('#unit_type_id')).toHaveValue('1');
  await form.locator('#form_ok').click();
  const list = editor.locator('#form_list_units');
  await expect(list.locator('#table_list_units')).toContainText('Скрипт.js');
  await list.locator('#update_list_units').click();
  await saveMnemonicEditor(editor);
  await expect(editor.locator('#my_svg units_file unit_file')).toHaveAttribute('id', file);
  await editor.close();
  await ensureMenuLink(page, 'Ссылка', 'Схема');

  const view = async () => {
    await page.goto('/');
    await openProject(page, projectName);
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/open_mnemonic/${schemeId}/`);
    await page.locator('#menu_main').getByText('Ссылка', { exact: true }).click();
    const response = await loaded;
    expect(response.ok()).toBe(true);
    expect(await response.text()).toContain(code);
    await expect(page.locator('#main > svg#my_svg')).toHaveCSS('background-color', 'rgb(17, 34, 51)');
  };
  await test.step('Открыть схему с подключённым файлом', view);
  await test.step('Переименовать файл и проверить прежнюю привязку', async () => {
    await openFileManager(page);
    await expandFileFolder(page, folder);
    await renameFileItem(page, file, 'Новый скрипт.js');
    await openFileManager(page);
    await expandFileFolder(page, folder);
    await expect(fileNode(page, file)).toHaveText('Новый скрипт.js');
    await page.locator('#panel_right [title="Мнемосхемы"]').click();
    const fresh = page.context().waitForEvent('response', r => new URL(r.url()).pathname === `/editor_mnemonic/${schemeId}/`);
    editor = await openMnemonicEditor(page, 'Схема');
    expect(await (await fresh).text()).toContain(file);
    await editor.locator('#btn_file').click();
    await expect(editor.locator('#form_list_units #table_list_units tr:not([header])')).toHaveCount(1);
    await editor.locator('#form_list_units #form_cancel').click();
    await editor.close();
    await view();
  });
});
