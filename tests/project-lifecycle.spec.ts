import type { Page } from '@playwright/test';
import { expect, test as base } from './helpers/test';
import { saveOwned, requireOwned } from './helpers/owned';
import { newRecoveryJournal, recoverResources } from './helpers/recovery';
import { ensureVirtualDevice, ensureVirtualTag, openDeviceTags, openDeviceTree, openProject, projectName, setTagValue, signInAsAdmin, signOut, waitForIdle } from './helpers/scada';

async function projects(page: Page) {
  const loaded = page.waitForResponse(r => r.ok() && new URL(r.url()).pathname === '/edit_projects/');
  await page.locator('#panel_right [title="Проекты"]').click(); await (await loaded).finished(); await waitForIdle(page);
}
const test = base.extend<{ ownProject: string }>({
  ownProject: async ({ page, browser, onCleanup }, use) => {
    onCleanup(async () => { await recoverResources(browser, newRecoveryJournal()); });
    await signInAsAdmin(page); await projects(page);
    await expect(page.locator('#table_option').getByRole('cell', { name: 'Проект', exact: true }), 'Занятый проект не изменяем').toHaveCount(0);
    await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click();
    const form = page.locator('#form_edit_project'); await form.locator('#name').fill('Проект');
    const id = await saveOwned(page, '/save_project/', 'project_id', () => form.locator('#form_ok').click());
    await expect(form).toBeHidden(); await openProject(page, 'Проект'); await use(id);
  },
});
test.use({ actionTimeout: 10_000, recoveryKinds: ['project', 'device', 'tag'] });
test.beforeEach(() => { test.setTimeout(300_000); });

async function content(page: Page) {
  await openDeviceTree(page);
  const device = await ensureVirtualDevice(page, 'Устройство'); const deviceId = (await device.getAttribute('node_id'))!;
  await openDeviceTags(page, 'Устройство');
  const tag = await ensureVirtualTag(page, { id: 1, name: 'Тег', type: 'Float' }); const tagId = (await tag.getAttribute('rec_id'))!;
  await expect(tag.locator('td[id^="v"]')).toHaveText('0'); await setTagValue(page, 'Тег', 7);
  await expect(tag.locator('td[id^="v"]')).toHaveText('7'); return { deviceId, tagId };
}
async function checkContent(page: Page, ids: { deviceId: string; tagId: string }) {
  await openDeviceTree(page); await expect(page.locator(`.devices_tree_title[node_id="${ids.deviceId}"]`)).toHaveText('Устройство');
  await openDeviceTags(page, 'Устройство'); await expect(page.locator(`#table_option tr[rec_id="${ids.tagId}"] td[id^="v"]`)).toHaveText('7');
}

test('Переименование проекта сохраняет устройство и тег', { tag: ['@project', '@base', '@case-0194'] }, async ({ page, ownProject }) => {
  const ids = await content(page);
  await test.step('Изменить имя собственного проекта', async () => {
    await projects(page); await expect(page.locator('#table_option').getByRole('cell', { name: 'Новый проект', exact: true })).toHaveCount(0);
    const row = page.locator(`#table_option tr[rec_id="${ownProject}"]`); await requireOwned(page, row, 'rec_id', 'project'); await row.locator('td.edit').click();
    const form = page.locator('#form_edit_project'); await form.locator('#name').fill('Новый проект');
    const saved = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === `/save_project/${ownProject}/`);
    await form.locator('#form_ok').click(); expect((await (await saved).json()).error).toBeFalsy(); await expect(form).toBeHidden();
  });
  await test.step('Перечитать проект и проверить данные после нового входа', async () => {
    await projects(page); await expect(page.locator(`#table_option tr[rec_id="${ownProject}"]`)).toContainText('Новый проект');
    await signOut(page); await signInAsAdmin(page); await openProject(page, 'Новый проект');
    expect(new URL(page.url()).searchParams.get('project_id')).toBe(ownProject); await checkContent(page, ids);
  });
});

test('Удаление проекта закрывает доступ к его данным', { tag: ['@project', '@base', '@case-0195'] }, async ({ page, ownProject }) => {
  const ids = await content(page); await openProject(page, projectName); await projects(page);
  const row = page.locator(`#table_option tr[rec_id="${ownProject}"]`); await requireOwned(page, row, 'rec_id', 'project'); await row.locator('td.delete').click();
  const confirm = page.locator('#my_confirm'); await expect(confirm).toBeVisible(); await expect(confirm).toContainText('Удалить');
  const removed = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/delete_project/');
  await confirm.locator('#btn_ok_confirm').click(); const result = await (await removed).json(); expect(result.error).toBeFalsy(); expect(result.ids.map(String)).toContain(ownProject);
  await projects(page); await expect(row).toHaveCount(0);
  await test.step('Проверить старые адреса после нового входа', async () => {
    await signOut(page); await signInAsAdmin(page);
    for (const path of ['/edit_devices/', `/edit_tags/${ids.deviceId}/`]) {
      const response = await page.request.get(`${path}?project_id=${ownProject}`, { maxRedirects: 0 });
      expect([403, 404], 'Сервер отклоняет чтение удалённого проекта').toContain(response.status());
    }
  });
});

test('Отмена действий с проектом сохраняет список и данные', { tag: ['@project', '@base', '@case-0196'] }, async ({ page, ownProject }) => {
  const ids = await content(page); await projects(page);
  const rows = page.locator('#table_option tr[rec_id]'); const before = await rows.evaluateAll(nodes => nodes.map(node => ({ id: node.getAttribute('rec_id'), text: node.textContent })));
  const form = page.locator('#form_edit_project');
  await test.step('Отменить создание проекта', async () => {
    await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click(); await form.locator('#name').fill('Отмена');
    await form.locator('#form_cancel').click(); await expect(form).toBeHidden();
  });
  await test.step('Отменить изменение и удаление проекта', async () => {
    const row = page.locator(`#table_option tr[rec_id="${ownProject}"]`); await requireOwned(page, row, 'rec_id', 'project');
    await row.locator('td.edit').click(); await form.locator('#name').fill('Отмена'); await form.locator('#form_cancel').click();
    await row.locator('td.delete').click(); const confirm = page.locator('#my_confirm'); await expect(confirm).toBeVisible();
    await confirm.locator('#btn_cancel_confirm').click(); await expect(confirm).toBeHidden();
  });
  await projects(page); expect(await rows.evaluateAll(nodes => nodes.map(node => ({ id: node.getAttribute('rec_id'), text: node.textContent })))).toEqual(before);
  await openProject(page, 'Проект'); await checkContent(page, ids);
});
