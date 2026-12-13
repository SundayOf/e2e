import { expect, test } from './helpers/test';
import {
  projectName, ensureAlarmThreshold, ensureProject, ensureTagAlarm,
  expectNewAlarmEvent, openProject, openTagAlarms, setTagValue, signIn,
} from './helpers/scada';
import { alarmName, alarmTag, cleanupAlarmTag, prepareAlarmTag } from './helpers/alarm';

test.use({ recoveryKinds: ['device', 'tag', 'alarm'] });

test('Снятие аварии при возврате к порогу', { tag: ['@alarm', '@base', '@case-0055'] }, async ({ page, onCleanup }) => {
  await signIn(page);
  await ensureProject(page, projectName);
  await openProject(page, projectName);
  onCleanup(async () => {
    await cleanupAlarmTag(page);
  });
  await prepareAlarmTag(page);
  await setTagValue(page, alarmTag, 0);
  await openTagAlarms(page, alarmTag);
  const configured = await ensureTagAlarm(page, alarmName);
  const alarmId = (await configured.getAttribute('rec_id'))!;
  await ensureAlarmThreshold(page, alarmName, 'more', '100');
  await page.locator('#form_edit_alarms_from_tag #form_cancel').click();

  const seen = await page.locator('#table_events tr[event_id]').evaluateAll(rows =>
    rows.map(row => row.getAttribute('event_id') || ''));
  const active = page.locator(`#table_alarms tr[id="${alarmId}"][status="1"]`);
  await setTagValue(page, alarmTag, 101);
  await expect(active).toBeVisible();
  await expectNewAlarmEvent(page, seen, alarmId, 'Сработала авария. v=101', 'ev_alert');
  await setTagValue(page, alarmTag, 100);
  await expect(active).toHaveCount(0);
  await expectNewAlarmEvent(page, seen, alarmId, 'Авария устранена. v=100', 'ev_check');
});
