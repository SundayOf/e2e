import type { Locator, Page } from '@playwright/test';
import { expect } from './test';
import { requireOwned, saveOwned } from './owned';
import { ensureVirtualTag, openDeviceTree, setTagValue, waitForIdle } from './scada';
import { expectDeviceUpdating } from './device-health';

export const treeNode = (page: Page, id: string) => page.locator(`#panel_main2 #main .devices_tree_title[node_id="${id}"]`);
export async function expandTreeGroup(page: Page, id: string) {
  const plus = page.locator(`#tree_${id} > .btn_tree_plus`); if (await plus.isVisible()) await plus.click();
}
export async function treeMenu(page: Page, id?: string) {
  if (id) { const node = treeNode(page, id); await requireOwned(page, node, 'node_id'); await node.click(); await node.click({ button: 'right' }); }
  else await page.locator('#panel_main2 #main').click({ button: 'right', position: { x: 100, y: 100 } });
  const menu = page.locator('#menu_devices'); await expect(menu).toHaveClass(/\bshow-menu\b/); return menu;
}
export async function addTreeNode(page: Page, kind: 'group' | 'device', name: string, parent?: string) {
  const menu = await treeMenu(page, parent); await menu.locator('#add_node > button').hover();
  await menu.locator(kind === 'group' ? '#item_add_device_group > button' : '#item_add_device > button').click();
  const form = page.locator(kind === 'group' ? '#form_edit_device_group' : '#form_edit_device_hub'); await expect(form).toBeVisible();
  await page.locator('#fade').click({ position: { x: 5, y: 5 } }); await form.locator('#title').fill(name);
  if (kind === 'device') await form.locator('#mode_select_device').selectOption({ label: 'Virtual' });
  const id = await saveOwned(page, kind === 'group' ? '/save_device_group/' : '/save_device/', 'node_id', () => form.locator('#form_ok').click());
  await expect(form).toBeHidden(); await openDeviceTree(page); if (parent) await expandTreeGroup(page, parent);
  await expect(treeNode(page, id)).toHaveText(name); if (kind === 'device') await expectDeviceUpdating(page, treeNode(page, id)); return id;
}
export async function openTreeTags(page: Page, id: string) {
  const menu = await treeMenu(page, id); await menu.locator('#item_tags_node_devices > button').click(); await expect(page.locator('#table_option')).toBeVisible(); await waitForIdle(page);
}
export async function addTreeTag(page: Page, deviceId: string, name = 'Тег') {
  await openTreeTags(page, deviceId); const row = await ensureVirtualTag(page, { id: 2, name, type: 'Float' });
  const id = (await row.getAttribute('rec_id'))!; await expect(row.locator('td[id^="v"]')).toHaveText('0');
  await setTagValue(page, name, 7); await expect(row.locator('td[id^="v"]')).toHaveText('7'); return id;
}
export async function editTreeDevice(page: Page, id: string, change: (form: Locator) => Promise<void>) {
  const menu = await treeMenu(page, id); await menu.locator('#item_edit_node_devices > button').click(); const form = page.locator('#form_edit_device_hub');
  await expect(form).toBeVisible(); await page.locator('#fade').click({ position: { x: 5, y: 5 } }); await change(form);
  const saved = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === `/save_device/${id}/`);
  await form.locator('#form_ok').click(); expect((await (await saved).json()).error).toBeFalsy(); await expect(form).toBeHidden();
}
export async function toggleTreeCheckbox(page: Page, selector: string, enabled: boolean) {
  const input = page.locator(selector); if (await input.isChecked() !== enabled) await input.locator('..').locator('span').first().click();
  await expect(input).toBeChecked({ checked: enabled });
}
export async function deleteTreeNode(page: Page, id: string, deleteDevices: boolean) {
  const menu = await treeMenu(page, id); await menu.locator('#item_delete_node_devices > button').click();
  const form = page.locator('#confirm_delete_nodes'); await expect(form).toBeVisible();
  await toggleTreeCheckbox(page, '#confirm_delete_nodes #delete_devices', deleteDevices);
  const saved = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/delete_device/');
  await form.locator('.buttons .btn_add').click(); expect((await (await saved).json()).error).toBeFalsy(); await expect(form).toBeHidden();
}
