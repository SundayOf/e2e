import type { Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { acknowledgeAlarm, prepareThresholdAlarm } from './helpers/alarm';
import { newRecoveryJournal, recoverResources } from './helpers/recovery';
import { openProject, openTagAlarms, projectName, setTagValue, signInAsAdmin } from './helpers/scada';

test.use({ actionTimeout: 10_000, recoveryKinds: ['device', 'tag', 'alarm', 'alarms_critical_options'] });

async function openStyles(page: Page) {
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/edit_alarms/' && r.ok());
  await page.locator('#panel_right [title="Аварии"]').click();
  await (await loaded).finished();
  await page.locator('[onclick="os.alarms.critical_options.list()"]').click();
  const list = page.locator('#form_list_alarms_critical_options:visible');
  await expect(list).toBeVisible();
  return list;
}

const colors = {
  fill_color_alarm: ['f0a0a0', 'rgb(240, 160, 160)'], font_color_alarm: ['102030', 'rgb(16, 32, 48)'],
  fill_color_fix: ['a0f0a0', 'rgb(160, 240, 160)'], font_color_fix: ['203040', 'rgb(32, 48, 64)'],
  fill_color_check: ['a0a0f0', 'rgb(160, 160, 240)'], font_color_check: ['304050', 'rgb(48, 64, 80)'],
};

test('Границы критичности и цвета состояний аварии', { tag: ['@alarm', '@alm10', '@base', '@case-0175'] }, async ({ page, browser, onCleanup }, info) => {
  test.setTimeout(180_000);
  onCleanup(async () => {
    try {
      if (info.status !== info.expectedStatus) {
        const path = info.outputPath('Критичность перед очисткой.png');
        await page.screenshot({ path, timeout: 3000 });
        await info.attach('Критичность перед очисткой', { path, contentType: 'image/png' });
      }
    } finally { await recoverResources(browser, newRecoveryJournal()); }
  });
  await signInAsAdmin(page);
  await openProject(page, projectName);
  const list = await openStyles(page);
  await expect(list.getByRole('cell', { name: 'Стиль', exact: true }), 'Занятое имя стиля не присваиваем').toHaveCount(0);
  const foreignCritical = await page.locator('#table_option tr[rec_id]').evaluateAll(rows => rows.map(row => Number(row.children[9]?.textContent?.trim())));
  expect(foreignCritical.every(value => Number.isInteger(value) && value >= 0 && value <= 999), 'Прочитана критичность существующих аварий').toBe(true);
  const before = await list.locator('#table_edit_critical_options tr[rec_id]').evaluateAll(rows => rows.map(row => ({
    id: row.getAttribute('rec_id'), start: Number(row.children[1].textContent), end: Number(row.children[2].textContent),
  })));
  expect(before.every(row => Number.isInteger(row.start) && Number.isInteger(row.end) && row.start >= 0 && row.end <= 999 && row.start <= row.end)).toBe(true);
  let start = 900;
  while (start > 0 && (before.some(row => row.start <= start + 3 && row.end >= start - 1) || foreignCritical.some(value => value >= start && value <= start + 2))) start -= 5;
  expect(start, 'Нужен свободный диапазон без изменения чужих стилей').toBeGreaterThan(0);
  const end = start + 2;
  await list.locator('#form_add').click();
  const form = page.locator('#form_edit_alarms_critical_options:visible');
  await expect(form).toBeVisible();
  await form.locator('#name').fill('Стиль');
  await form.locator('#start_critical').fill(String(start));
  await form.locator('#end_critical').fill(String(end));
  for (const [field, [hex, css]] of Object.entries(colors)) {
    await form.locator(`#${field}`).click();
    const picker = page.locator('#color_dialog_lite:visible');
    await picker.locator('input.Hex').fill('');
    await picker.locator('input.Hex').pressSequentially(hex);
    await picker.locator('input.Ok').click();
    await expect(form.locator(`#${field}`)).toHaveCSS('background-color', css);
  }
  const saved = page.waitForResponse(r => new URL(r.url()).pathname === '/save_alarms_critical_options/0/' && r.request().method() === 'POST');
  await form.locator('#form_ok').click();
  const result = await (await saved).json();
  expect(result.error).toBeFalsy();
  const styleId = String(result.option_id);
  expect(before.map(row => row.id)).not.toContain(styleId);
  expect(newRecoveryJournal().read().resources.some(resource => resource.kind === 'alarms_critical_options' && resource.id === styleId)).toBe(true);
  await list.locator('#form_cancel').click();
  const freshList = await openStyles(page);
  await freshList.locator(`#table_edit_critical_options tr[rec_id="${styleId}"] td.edit`).click();
  const fresh = page.locator('#form_edit_alarms_critical_options:visible');
  await expect(fresh.locator('#name')).toHaveValue('Стиль');
  await expect(fresh.locator('#start_critical')).toHaveValue(String(start));
  await expect(fresh.locator('#end_critical')).toHaveValue(String(end));
  for (const [field, [, css]] of Object.entries(colors)) await expect(fresh.locator(`#${field}`)).toHaveCSS('background-color', css);
  await fresh.locator('#form_cancel').click();
  await freshList.locator('#form_cancel').click();
  await prepareThresholdAlarm(page);
  const alarm = newRecoveryJournal().read().resources.filter(resource => resource.kind === 'alarm');
  expect(alarm).toHaveLength(1);
  const id = alarm[0].id;
  const row = page.locator(`#table_alarms tr[id="${id}"]`);
  const evidence: unknown[] = [];
  for (const critical of [start - 1, start, end, end + 1]) await test.step(`Критичность ${critical}`, async () => {
    await openTagAlarms(page, 'Тег');
    await page.locator(`#table_edit_alarms tr[rec_id="${id}"] td.edit`).last().click();
    const settings = page.locator('#form_edit_alarm:visible');
    await settings.locator('#critical_alarm').fill(String(critical));
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_alarm/${id}/`);
    await settings.locator('#form_ok').click();
    expect((await (await saved).json()).error).toBeFalsy();
    await page.locator(`#table_edit_alarms tr[rec_id="${id}"] td.edit`).last().click();
    await expect(settings.locator('#critical_alarm')).toHaveValue(String(critical));
    await settings.locator('#form_cancel').click();
    await page.locator('#form_edit_alarms_from_tag:visible #form_cancel').click();
    const inside = critical >= start && critical <= end;
    const check = async (status: string, suffix: 'alarm' | 'fix' | 'check') => {
      await expect(row).toHaveAttribute('status', status);
      if (inside) {
        await expect(row).toHaveCSS('background-color', colors[`fill_color_${suffix}`][1]);
        await expect(row).toHaveCSS('color', colors[`font_color_${suffix}`][1]);
      } else {
        await expect(row).not.toHaveCSS('background-color', colors[`fill_color_${suffix}`][1]);
        await expect(row).not.toHaveCSS('color', colors[`font_color_${suffix}`][1]);
      }
    };
    await setTagValue(page, 'Тег', 101);
    await check('1', 'alarm');
    await setTagValue(page, 'Тег', 0);
    await check('2', 'fix');
    await setTagValue(page, 'Тег', 101);
    await expect(row).toHaveAttribute('status', '1');
    await acknowledgeAlarm(page, row);
    await check('3', 'check');
    evidence.push({ critical, inside, status: await row.getAttribute('status') });
    await setTagValue(page, 'Тег', 0);
    await expect(row).toHaveCount(0);
  });
  await info.attach('Границы собственного стиля', { body: JSON.stringify({ styleId, alarmId: id, start, end, evidence }), contentType: 'application/json' });
});
