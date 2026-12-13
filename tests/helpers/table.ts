import type { Page, TestInfo } from '@playwright/test';
import { expect } from '@playwright/test';
import { saveOwned } from './owned';
import { chooseTag, ensureVirtualDevice, ensureVirtualTag, openDeviceTags, openDeviceTree, setTagValue } from './scada';
import { ensureMenuLink } from './menu';
import { openViewList, viewRow } from './view';
import { newRecoveryJournal, recoverResources } from './recovery';

export type OwnTable = { id: string; deviceId: string; menuId: string; name: string; tags: { id: string; name: string; rowId: string }[] };

export async function createTableData(page: Page, onCleanup: (action: () => Promise<void>) => void, info: TestInfo) {
  const table: OwnTable = { id: '', deviceId: '', menuId: '', name: 'Таблица', tags: [] };
  onCleanup(async () => {
    if (info.status !== info.expectedStatus) {
      const path = info.outputPath('Таблица перед очисткой.png');
      await page.screenshot({ path, timeout: 3000 });
      await info.attach('Таблица перед очисткой', { path, contentType: 'image/png' });
    }
    const browser = page.context().browser();
    if (!browser) throw new Error('Для восстановления нужен браузер');
    await recoverResources(browser, newRecoveryJournal());
  });
  await openDeviceTree(page);
  await ensureVirtualDevice(page, 'Устройство', id => { table.deviceId = id; });
  await openDeviceTags(page, 'Устройство');
  for (const [index, name, value] of [[2, 'Тег', 2], [3, 'Тег 2', 9]] as const) {
    const row = await ensureVirtualTag(page, { id: index, name, type: 'Float' });
    table.tags.push({ id: (await row.getAttribute('rec_id'))!, name, rowId: '' });
    await expect(row.locator('td[id^="v"]')).toHaveText('0');
    await setTagValue(page, name, value);
  }
  await openViewList(page, 'Таблицы тегов');
  await expect(viewRow(page, table.name), 'Существующую таблицу не присваиваем').toHaveCount(0);
  await page.locator('#header_main .btn_add[onclick="os.tags.table.edit(\'-\')"]').click();
  const form = page.locator('#form_edit_table_tags:visible');
  await form.locator('#name').fill(table.name);
  table.id = await saveOwned(page, '/save_table_tags/', 'table_id', () => form.locator('#form_ok').click());
  await openViewList(page, 'Таблицы тегов');
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/list_table_tag/${table.id}/` && r.ok());
  await page.locator(`#table_option tr[rec_id="${table.id}"] td.tag2`).click();
  await (await loaded).finished();
  for (const tag of table.tags) {
    await page.locator('#header_main .btn_add[onclick="os.tags.table.tags.edit(\'\')"]').click();
    const form = page.locator('#form_edit_table_tag:visible');
    await form.locator('#name_table_tag').fill(tag.name);
    await chooseTag(page, form.locator('.select_tag_tree'), 'Устройство', tag.name);
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === '/save_table_tag/' && r.request().method() === 'POST');
    await form.locator('#form_ok').click();
    const result = await (await saved).json();
    expect(result.error).toBeFalsy();
    expect(result.table_tag_id).toBeTruthy();
    tag.rowId = String(result.table_tag_id);
    await expect(page.locator(`#table_option tr[rec_id="${tag.rowId}"]`)).toContainText(`Устройство//${tag.name}`);
  }
  await ensureMenuLink(page, 'Таблица', table.name, id => { table.menuId = id; });
  return table;
}

export async function showTable(page: Page, table: OwnTable) {
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/open_table_tags/${table.id}/`);
  await page.locator('#menu_main').getByText('Таблица', { exact: true }).click();
  const response = await loaded;
  expect(response.ok()).toBe(true);
  await response.finished();
  await expect(page.locator('#table_option.table_tags')).toBeVisible();
  return response;
}
