import type { Request } from '@playwright/test';
import { expect, test } from './helpers/test';
import { setObjectAccess } from './helpers/access';
import { deleteMenuLink, ensureMenuLink, openMenuEditor } from './helpers/menu';
import { requireOwned, saveOwned } from './helpers/owned';
import { setPermissionRights } from './helpers/permissions';
import { chooseTag, deleteVirtualDeviceIfPresent, ensureVirtualDevice, ensureVirtualTag, openDeviceTags, openDeviceTree, openProject, projectName, setTagValue, signIn, signInAsAdmin, signOut, waitForIdle } from './helpers/scada';
import { replayUiPost } from './helpers/security';

test.use({ actionTimeout: 10_000, recoveryKinds: ['device', 'tag', 'report', 'report_tag', 'menu_item'] });

test('Доступ к экранному отчёту через пользователя и группу', {
  tag: ['@access', '@reports', '@rights', '@mixed', '@permissions', '@case-0131'],
}, async ({ page, permissionData, onCleanup }) => {
  test.setTimeout(150_000);
  if (!permissionData) throw new Error('Не создан временный пользователь');
  const name = 'Доступ к отчёту';
  const deviceName = 'Источник отчёта';
  const tagName = 'Уровень';
  let reportId = '';
  let menuId = '';
  let deviceId = '';
  const reportRow = () => page.locator(`#table_option tr[rec_id="${reportId}"]`);
  const menuRow = () => page.locator(`#panel_main2 #main .devices_tree_title[item_id="${menuId}"]`);
  const openReports = async () => {
    await waitForIdle(page);
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/edit_reports/' && r.ok());
    await page.locator('#panel_right [title="Отчеты"]').click();
    await (await loaded).finished();
    await waitForIdle(page);
  };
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
    if (reportId) {
      await openReports();
      if (await reportRow().count()) {
        await requireOwned(page, reportRow());
        await expect(reportRow().getByRole('cell', { name, exact: true })).toHaveCount(1);
        await reportRow().locator('td.delete').click();
        const confirm = page.locator('#my_confirm');
        await expect(confirm).toContainText('Удалить');
        const removed = page.waitForResponse(r => new URL(r.url()).pathname === '/delete_report/' && r.request().method() === 'POST');
        await confirm.locator('#btn_ok_confirm').click();
        const response = await removed;
        expect(response.ok()).toBe(true);
        expect((await response.json()).error).toBeFalsy();
      }
      await openReports();
      await expect(reportRow()).toHaveCount(0);
    }
    if (deviceId) {
      await openDeviceTree(page);
      const device = page.locator(`.devices_tree_title[node_id="${deviceId}"]`);
      if (await device.count()) {
        await expect(device).toHaveText(deviceName);
        await deleteVirtualDeviceIfPresent(page, deviceName);
      }
      await openDeviceTree(page);
      await expect(device).toHaveCount(0);
    }
  });
  await signInAsAdmin(page);
  await openProject(page, projectName);
  await openDeviceTree(page);
  await ensureVirtualDevice(page, deviceName, id => { deviceId = id; });
  await openDeviceTags(page, deviceName);
  const tag = await ensureVirtualTag(page, { id: 2, name: tagName, type: 'Float', trend: 1 });
  await openDeviceTree(page);
  await openDeviceTags(page, deviceName);
  await expect(tag.locator('td[id^="v"]')).toHaveText('0');
  await setTagValue(page, tagName, 23);
  await openReports();
  await expect(page.locator('#table_option').getByRole('cell', { name, exact: true }), 'Существующий отчёт не изменяем').toHaveCount(0);
  await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click();
  const form = page.locator('#form_edit_report');
  await expect(form).toBeVisible();
  await form.locator('#name').fill(name);
  if (!await form.locator('#is_default_param').isChecked()) await form.locator('#is_default_param').locator('..').locator('span').click();
  await expect(form.locator('#is_default_param')).toBeChecked();
  await form.locator('#default_type_out').selectOption('1');
  await form.locator('#default_last_period').selectOption({ label: '1 мин' });
  reportId = await saveOwned(page, '/save_report/', 'report_id', () => form.locator('#form_ok').click());
  await expect(form).toBeHidden();
  await openReports();
  const created = page.locator('#table_option tr[rec_id]').filter({ has: page.getByRole('cell', { name, exact: true }) });
  await expect(created).toHaveCount(1);
  await expect(created).toHaveAttribute('rec_id', reportId);
  const openTags = async () => {
    await openReports();
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/edit_report_tags/${reportId}/` && r.ok());
    await reportRow().locator('td.tag2').click();
    await (await loaded).finished();
    await waitForIdle(page);
  };
  await openTags();
  await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click();
  const tagForm = page.locator('#form_edit_report_tag');
  await expect(tagForm).toBeVisible();
  await chooseTag(page, tagForm.locator('.select_tag_tree'), deviceName, tagName);
  await tagForm.locator('#name_report_tag').fill(tagName);
  const tagSaved = page.waitForResponse(r => new URL(r.url()).pathname.startsWith('/save_report_tag/') && r.request().method() === 'POST');
  await tagForm.locator('#form_ok').click();
  const tagResponse = await tagSaved;
  expect(tagResponse.ok()).toBe(true);
  const tagRequest = JSON.parse(tagResponse.request().postData()!);
  expect(tagRequest.report_id).toBe(reportId);
  expect(tagRequest.tag_name).toBe(`${deviceName}//${tagName}`);
  const tagResult = await tagResponse.json();
  expect(tagResult.error).toBeFalsy();
  const reportTag = tagResult.report_tag_id;
  expect(Number.isSafeInteger(reportTag) && reportTag > 0).toBe(true);
  await openTags();
  await expect(page.locator(`#table_option tr[rec_id="${reportTag}"]`)).toContainText(tagName);
  await ensureMenuLink(page, name, name, id => { menuId = id; });
  const route = `/create_report/${reportId}/`;
  let source: Request | undefined;
  const openReport = async () => {
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === route && r.request().method() === 'POST');
    await page.locator('#menu_main').getByText(name, { exact: true }).click();
    const result = await loaded;
    expect(result.ok()).toBe(true);
    expect(await result.text()).toContain(name);
    await expect(page.locator('#panel_main2')).toContainText(name);
    await expect(page.locator('#panel_main2 table').first()).toBeVisible();
    source = result.request();
  };
  await openReport();
  await openMenuEditor(page);
  await setObjectAccess(page, menuRow(), 'menu', 'user', true);
  await setPermissionRights(page, permissionData, 'group', []);
  for (const [personal, group] of [[false, false], [true, false], [true, true], [false, true], [false, false]]) {
    await test.step(`Доступ: пользователь ${personal ? 'включён' : 'выключен'}, группа ${group ? 'включена' : 'выключена'}`, async () => {
      await openReports();
      await setObjectAccess(page, reportRow(), 'report', 'user', personal);
      await setObjectAccess(page, reportRow(), 'report', 'group', group);
      await signOut(page);
      await signIn(page);
      await expect(page.locator('#prjName')).toContainText(projectName);
      await expect(page.locator('#panel_right [title="Отчеты"]')).toBeHidden();
      if (personal || group) await openReport();
      else {
        if (!source) throw new Error('Не получен успешный запрос создания отчёта');
        let body = source.postDataBuffer();
        if (body?.length) {
          const payload = JSON.parse(body.toString());
          if (payload && Object.hasOwn(payload, 'session_tab')) {
            payload.session_tab = await page.evaluate(() => (window as unknown as { session_tab: string }).session_tab);
            body = Buffer.from(JSON.stringify(payload));
          }
        }
        const rejected = body?.length
          ? await replayUiPost(page, source, source.url(), body)
          : await page.request.post(source.url(), { headers: { 'X-Requested-With': 'XMLHttpRequest' }, maxRedirects: 0 });
        expect([403, 404], 'Без ACL сервер не должен создавать отчёт').toContain(rejected.status());
      }
      await enterAdmin();
    });
  }
});
