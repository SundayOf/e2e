import type { APIResponse, FrameLocator, Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { createTableData, showTable } from './helpers/table';
import { setObjectAccess } from './helpers/access';
import { saveOwned } from './helpers/owned';
import { addLinkerObject, openViewList, viewRow } from './helpers/view';
import { ensureMenuLink, openMenuEditor } from './helpers/menu';
import { setPermissionRights } from './helpers/permissions';
import { openDeviceTags, openDeviceTree, openProject, projectName, setTagValue, signIn, signInAsAdmin } from './helpers/scada';
import { bootstrapData } from './helpers/bootstrap-data';

test.use({ isolatedUser: true, actionTimeout: 10_000, recoveryKinds: ['device', 'tag', 'table_tags', 'table_tag', 'menu_item', 'linker'] });

async function createPanel(page: Page) {
  await openViewList(page, 'Компоновщики');
  await expect(viewRow(page, 'Компоновщик'), 'Чужой компоновщик не используем').toHaveCount(0);
  await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click();
  await page.locator('#form_edit_linker:visible #name').fill('Компоновщик');
  const id = await saveOwned(page, '/save_linker/', 'linker_id', () => page.locator('#form_edit_linker:visible #form_ok').click());
  const popup = page.waitForEvent('popup');
  await page.locator(`#table_option tr[rec_id="${id}"] td.mnemonic_editor`).click();
  const editor = await popup;
  try {
    await expect(editor.locator('.ace_editor')).toBeVisible();
    await addLinkerObject(editor, 'таблицу тегов', 'Таблица');
    const source = await editor.locator('.ace_editor').evaluate(node => (node as HTMLElement & { env: { editor: { getValue(): string } } }).env.editor.getValue());
    expect(source).toContain('table-tags-path="Таблица"');
    const saved = editor.waitForResponse(r => new URL(r.url()).pathname === `/save_editor_linker/${id}/` && r.request().method() === 'POST');
    await editor.locator('#panel_top [title="Сохранить"]').click();
    expect((await saved).ok()).toBe(true);
    const loaded = editor.waitForResponse(r => new URL(r.url()).pathname === `/load_linker_html/${id}/` && r.ok());
    await editor.reload();
    expect(await (await loaded).text()).toBe(source);
  } finally { await editor.close(); }
  let menuId = '';
  await ensureMenuLink(page, 'Компоновщик', 'Компоновщик', id => { menuId = id; });
  return { id, menuId };
}

function value(scope: Page | FrameLocator, name: string) {
  return scope.locator('#table_option.table_tags').getByRole('cell', { name, exact: true }).locator('..').locator('span[id^="v_"]');
}

async function checkResponse(response: Pick<APIResponse, 'text' | 'ok' | 'status'>, allowed: boolean, tagIds: string[]) {
  const html = await response.text();
  if (allowed) {
    expect(response.ok()).toBe(true);
    for (const id of tagIds) expect(html).toContain(`v_${id}`);
  } else {
    const denied = [403, 404].includes(response.status()) || response.status() === 200 && /Нет прав/i.test(html);
    expect(denied, 'Без ACL сервер отклоняет прямой маршрут таблицы').toBe(true);
    for (const id of tagIds) expect(html).not.toContain(id);
    expect(html).not.toContain('class="table_tags"');
  }
  return response.status();
}

test('Личные и групповые права прямого и вложенного просмотра таблицы', { tag: ['@tagtable', '@tbl08', '@access', '@base', '@case-0163'] }, async ({ page, browser, permissionData, onCleanup }, info) => {
  test.setTimeout(180_000);
  if (!permissionData) throw new Error('Не создан временный пользователь');
  await signInAsAdmin(page);
  await openProject(page, projectName);
  const table = await createTableData(page, onCleanup, info);
  const directUrl = (await showTable(page, table)).url();
  const panel = await createPanel(page);
  const nestedLoaded = page.waitForResponse(r => new URL(r.url()).pathname === `/open_linker_table_tags/${table.id}/`);
  await page.locator('#menu_main').getByText('Компоновщик', { exact: true }).click();
  const nestedResponse = await nestedLoaded;
  expect(nestedResponse.ok()).toBe(true);
  const nestedUrl = nestedResponse.url();
  const adminFrame = page.frameLocator('#panel_main2 iframe#main').frameLocator(`[table-tags-id="${table.id}"] iframe`);
  await expect(value(adminFrame, 'Тег')).toHaveText('2');
  await expect(value(adminFrame, 'Тег 2')).toHaveText('9');
  await info.attach('Команды встроенного представления', { body: JSON.stringify(await value(adminFrame, 'Тег').evaluate(node => ({ html: node.parentElement?.parentElement?.outerHTML, onclick: node.getAttribute('onclick') }))), contentType: 'application/json' });
  await setPermissionRights(page, permissionData, 'group', []);
  for (const id of [table.menuId, panel.menuId]) {
    await openMenuEditor(page);
    await setObjectAccess(page, page.locator(`#panel_main2 #main .devices_tree_title[item_id="${id}"]`), 'menu', 'user', true);
  }
  await openViewList(page, 'Компоновщики');
  await setObjectAccess(page, page.locator(`#table_option tr[rec_id="${panel.id}"]`), 'linker', 'user', true);
  const context = await browser.newContext({ baseURL: bootstrapData.baseURL, ignoreHTTPSErrors: true });
  const operator = await context.newPage();
  onCleanup(async () => {
    try {
      if (info.status !== info.expectedStatus) {
        const path = info.outputPath('Доступ к таблице перед очисткой.png');
        await operator.screenshot({ path, timeout: 3000 });
        await info.attach('Доступ к таблице перед очисткой', { path, contentType: 'image/png' });
      }
    } finally { await context.close(); }
  });
  await signIn(operator, permissionData);
  await openProject(operator, projectName);
  await expect(operator.locator('#panel_right [title="Таблицы тегов"]')).toBeHidden();
  const results: unknown[] = [];
  let next = 20;
  for (const [personal, group] of [[false, false], [true, false], [true, true], [false, true], [false, false]]) await test.step(`Доступ: пользователь ${personal ? 'включён' : 'выключен'}, группа ${group ? 'включена' : 'выключена'}`, async () => {
    await openViewList(page, 'Таблицы тегов');
    const row = page.locator(`#table_option tr[rec_id="${table.id}"]`);
    await setObjectAccess(page, row, 'table_tags', 'user', personal);
    await setObjectAccess(page, row, 'table_tags', 'group', group);
    const allowed = personal || group;
    await operator.goto('/');
    await expect(operator.locator('#logout')).toBeVisible();
    await openProject(operator, projectName);
    const directStatus = await checkResponse(await operator.request.get(directUrl, { maxRedirects: 0 }), allowed, table.tags.map(tag => tag.id));
    const nestedStatus = await checkResponse(await operator.request.get(nestedUrl, { maxRedirects: 0 }), allowed, table.tags.map(tag => tag.id));
    if (allowed) {
      await showTable(operator, table);
      const current = next === 20 ? 2 : next - 1;
      await expect(value(operator, 'Тег')).toHaveText(String(current));
      await expect(value(operator, 'Тег 2')).toHaveText('9');
      const loaded = operator.waitForResponse(r => new URL(r.url()).pathname === `/open_linker_table_tags/${table.id}/`);
      await operator.locator('#menu_main').getByText('Компоновщик', { exact: true }).click();
      expect((await loaded).ok()).toBe(true);
      const frame = operator.frameLocator('#panel_main2 iframe#main').frameLocator(`[table-tags-id="${table.id}"] iframe`);
      await expect(value(frame, 'Тег')).toHaveText(String(current));
      await expect(value(frame, 'Тег 2')).toHaveText('9');
      await openDeviceTree(page);
      await openDeviceTags(page, 'Устройство');
      await setTagValue(page, 'Тег', next);
      await expect(value(frame, 'Тег')).toHaveText(String(next));
      await expect(value(frame, 'Тег 2')).toHaveText('9');
      next++;
    } else {
      const loaded = operator.waitForResponse(r => new URL(r.url()).pathname === `/open_linker_table_tags/${table.id}/`);
      await operator.locator('#menu_main').getByText('Компоновщик', { exact: true }).click();
      const deniedResponse = await loaded;
      await deniedResponse.finished();
      await checkResponse(deniedResponse, false, table.tags.map(tag => tag.id));
      const layout = operator.frameLocator('#panel_main2 iframe#main');
      await expect(layout.locator(`[table-tags-id="${table.id}"]`)).toBeVisible();
      const frame = layout.frameLocator(`[table-tags-id="${table.id}"] iframe`);
      await expect(frame.locator('#table_option.table_tags')).toHaveCount(0);
      await expect(frame.locator('span[id^="v_"]')).toHaveCount(0);
    }
    results.push({ personal, group, directStatus, nestedStatus });
  });
  await info.attach('Маршруты и права таблицы', { body: JSON.stringify({ tableId: table.id, panelId: panel.id, results }), contentType: 'application/json' });
});
