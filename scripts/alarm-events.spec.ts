import { expect, test } from '@playwright/test';
import { expectNewAlarmEvent } from '../tests/helpers/scada';

const own = '1'.repeat(32);
const other = '2'.repeat(32);
const detail = 'Авария устранена. v=0';

test('Событие найдено по ID аварии, а не по общему имени', async ({ page }) => {
  await page.setContent(`<table id="table_events"><tr alarm_id="${own}" event_id="new"><td class="ev_check">${detail}</td><td>Авария</td></tr></table>`);
  await expectNewAlarmEvent(page, [], own, detail, 'ev_check');
});

test('Одноимённое чужое событие и прежний ID не подходят', async ({ page }) => {
  await page.setContent(`<table id="table_events">
    <tr alarm_id="${own}" event_id="old"><td class="ev_check">${detail}</td><td>Авария</td></tr>
    <tr alarm_id="${other}" event_id="new"><td class="ev_check">${detail}</td><td>Авария</td></tr>
  </table>`);
  await expect(expectNewAlarmEvent(page, ['old'], own, detail, 'ev_check')).rejects.toThrow(/Timeout/);
});
