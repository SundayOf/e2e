import type { BrowserContext, Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { setAlarmPanelVisibility, setObjectAccess } from './helpers/access';
import { acknowledgeAlarm, alarmDevice, alarmName, alarmTag, cleanupAlarmTag, prepareThresholdAlarm } from './helpers/alarm';
import { rememberCreated } from './helpers/owned';
import { permissionScopes } from './helpers/permission-scope';
import { openDeviceTags, openDeviceTree, openProject, openTagAlarms, projectName, setTagValue, signIn, signInAsAdmin, signOut } from './helpers/scada';

test.use({ actionTimeout: 10_000, recoveryKinds: ['device', 'tag', 'alarm'] });

test('Подтверждение аварии и отзыв доступа в открытой сессии', {
  tag: ['@access', '@alarm', '@rights', '@mixed', '@permissions', '@case-0130'],
}, async ({ page, browser, permissionData, onCleanup }) => {
  test.setTimeout(150_000);
  if (!permissionData) throw new Error('Не создан временный пользователь');
  onCleanup(async () => {
    await page.goto('/');
    if (await page.locator('#logout').isVisible()) await signOut(page);
    await signInAsAdmin(page);
    await openProject(page, projectName);
    await cleanupAlarmTag(page);
  });
  await signInAsAdmin(page);
  await openProject(page, projectName);
  const event = await prepareThresholdAlarm(page);
  await openTagAlarms(page, alarmTag);
  const alarmId = (await page.locator('#table_edit_alarms tr[rec_id]').filter({ hasText: alarmName }).getAttribute('rec_id'))!;
  await page.locator('#form_edit_alarms_from_tag #form_cancel').click();
  await setAlarmPanelVisibility(page, true);
  const access = async (actor: Page, kind: 'user' | 'group', allowed: boolean) => {
    await openDeviceTree(actor);
    await openDeviceTags(actor, alarmDevice);
    await openTagAlarms(actor, alarmTag);
    await setObjectAccess(actor, actor.locator(`#table_edit_alarms tr[rec_id="${alarmId}"]`), 'alarm', kind, allowed);
    await actor.locator('#form_edit_alarms_from_tag #form_cancel').click();
  };
  for (const kind of ['user', 'group'] as const) {
    await test.step(kind === 'user' ? 'Подтвердить по разрешению пользователя' : 'Подтвердить по разрешению группы', async () => {
      await access(page, 'user', kind === 'user');
      await access(page, 'group', kind === 'group');
      await setTagValue(page, alarmTag, 101);
      await expect(event).toHaveAttribute('status', '1');
      await signOut(page);
      await signIn(page);
      await openProject(page, projectName);
      await acknowledgeAlarm(page, event);
      await signOut(page);
      await signInAsAdmin(page);
      await openProject(page, projectName);
      await expect(event).toHaveAttribute('status', '3');
      await openDeviceTree(page);
      await openDeviceTags(page, alarmDevice);
      await setTagValue(page, alarmTag, 0);
      await expect(event).toHaveCount(0);
    });
  }
  await access(page, 'user', true);
  await access(page, 'group', false);
  await setTagValue(page, alarmTag, 101);
  await expect(event).toHaveAttribute('status', '1');
  const eventId = await event.getAttribute('id');
  expect(eventId).toBeTruthy();
  await signOut(page);
  await signIn(page);
  await openProject(page, projectName);
  await expect(event).toBeVisible();
  let adminContext: BrowserContext | undefined;
  onCleanup(async () => {
    if (adminContext) permissionScopes.delete(adminContext);
    await adminContext?.close();
  });
  adminContext = await browser.newContext({ baseURL: page.url(), ignoreHTTPSErrors: true });
  permissionScopes.set(adminContext, permissionData);
  const admin = await adminContext.newPage();
  await signInAsAdmin(admin);
  await openProject(admin, projectName);
  rememberCreated(admin, alarmId);
  await access(admin, 'user', false);
  await page.bringToFront();
  await test.step('После отзыва доступа открытая сессия не подтверждает аварию', async () => {
    if (await event.locator('td.check_alarm').isVisible()) {
      const rejected = page.waitForResponse(r => new URL(r.url()).pathname === `/check_alarm/${eventId}/`);
      await event.locator('td.check_alarm').click();
      expect([200, 403]).toContain((await rejected).status());
    }
    const path = `/check_alarm/${eventId}/?project_id=${permissionData.ids.project}`;
    expect([200, 403]).toContain((await page.request.get(path, { maxRedirects: 0 })).status());
    await expect(event).toHaveAttribute('status', '1');
    await admin.reload();
    await expect(admin.locator('#prjName')).toContainText(projectName);
    const fresh = admin.locator(`#table_alarms tr[id="${eventId}"]`);
    await expect(fresh).toHaveAttribute('status', '1');
    await admin.waitForTimeout(2000);
    await expect(fresh).toHaveAttribute('status', '1');
    const control = await admin.request.get(path, { maxRedirects: 0 });
    expect(control.ok()).toBe(true);
    expect((await control.json()).error).toBeFalsy();
    await expect(fresh).toHaveAttribute('status', '3');
  });
});
