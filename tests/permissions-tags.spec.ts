import type { Request } from '@playwright/test';
import { expect, test } from './helpers/test';
import { setTagWriteAccess } from './helpers/access';
import { replayUiPost } from './helpers/security';
import {
  deleteVirtualDeviceIfPresent, ensureVirtualDevice, ensureVirtualTag, openDeviceTags,
  openDeviceTree, openProject, projectName, setTagValue, signIn, signInAsAdmin, signOut,
} from './helpers/scada';

test.use({ recoveryKinds: ['device', 'tag'] });

test('Личное и групповое разрешение записи тега', {
  tag: ['@access', '@rights', '@tags', '@mixed', '@permissions', '@case-0125'],
}, async ({ page, onCleanup }) => {
  test.setTimeout(120_000);
  const deviceName = 'Проверка записи';
  const tagName = 'Уровень воды';
  let deviceId = '';
  onCleanup(async () => {
    if (!deviceId) return;
    await page.goto('/');
    if (await page.locator('#logout').isVisible()) await signOut(page);
    await signInAsAdmin(page);
    await openProject(page, projectName);
    await openDeviceTree(page);
    const device = page.locator(`.devices_tree_title[node_id="${deviceId}"]`);
    if (await device.count()) {
      await expect(device).toHaveText(deviceName);
      await deleteVirtualDeviceIfPresent(page, deviceName);
    }
    await openDeviceTree(page);
    await expect(device).toHaveCount(0);
  });
  await signInAsAdmin(page);
  await openProject(page, projectName);
  await openDeviceTree(page);
  await expect(page.locator('.devices_tree_title').and(page.getByText(deviceName, { exact: true })), 'Существующее устройство не изменяем').toHaveCount(0);
  deviceId = (await (await ensureVirtualDevice(page, deviceName)).getAttribute('node_id'))!;
  await openDeviceTags(page, deviceName);
  const tag = await ensureVirtualTag(page, { id: 1, name: tagName, type: 'Float' });
  const id = (await tag.getAttribute('rec_id'))!;
  await setTagValue(page, tagName, 1);
  let value = 1;
  let source: Request | undefined;
  for (const [personal, group] of [[true, false], [true, true], [false, true], [false, false]]) {
    await test.step(`Запись: личное разрешение ${personal ? 'включено' : 'выключено'}, групповое ${group ? 'включено' : 'выключено'}`, async () => {
      await setTagWriteAccess(page, tag, 'user', personal);
      await setTagWriteAccess(page, tag, 'group', group);
      await signOut(page);
      await signIn(page);
      await openProject(page, projectName);
      await openDeviceTree(page);
      await openDeviceTags(page, deviceName);
      const cell = page.locator(`#table_option tr[rec_id="${id}"] td[id^="v"]`);
      await expect(cell).toHaveText(String(value));
      const attempted = value + 1;
      if (personal || group) {
        const saved = page.waitForResponse(r => new URL(r.url()).pathname.startsWith('/set_value_tag/') && r.request().method() === 'POST');
        await setTagValue(page, tagName, attempted);
        source = (await saved).request();
        value = attempted;
      } else {
        await cell.click();
        await expect(page.locator('#form_edit')).toBeHidden();
        if (!source) throw new Error('Не получен успешный запрос записи тега');
        const sessionTab = await page.evaluate(() => (window as unknown as { session_tab: string }).session_tab);
        expect(sessionTab).toMatch(/^[a-f\d]{32}$/i);
        const payload = JSON.parse(source.postData()!);
        const response = await replayUiPost(page, source, source.url(),
          Buffer.from(JSON.stringify({ ...payload, value: String(attempted), session_tab: sessionTab })));
        expect([200, 403]).toContain(response.status());
      }
      await signOut(page);
      await signInAsAdmin(page);
      await openProject(page, projectName);
      await openDeviceTree(page);
      await openDeviceTags(page, deviceName);
      await expect(page.locator(`#table_option tr[rec_id="${id}"] td[id^="v"]`)).toHaveText(String(value));
    });
  }
});
