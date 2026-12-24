import type { Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { alarmEventIds, prepareThresholdAlarm } from './helpers/alarm';
import { expectNewAlarmEvent, openProject, openTagAlarms, projectName, setTagValue, signInAsAdmin } from './helpers/scada';
import { newRecoveryJournal, recoverResources } from './helpers/recovery';

test.use({ actionTimeout: 10_000, recoveryKinds: ['device', 'tag', 'alarm'] });
test.beforeEach(async ({ page, browser, onCleanup }, info) => {
  onCleanup(async () => {
    try {
      if (info.status !== info.expectedStatus) {
        const path = info.outputPath('Авария перед очисткой.png');
        await page.screenshot({ path, timeout: 3000 });
        await info.attach('Авария перед очисткой', { path, contentType: 'image/png' });
      }
    } finally { await recoverResources(browser, newRecoveryJournal()); }
  });
  await signInAsAdmin(page);
  await openProject(page, projectName);
});

async function configure(page: Page, fields: Record<string, string | boolean>) {
  await openTagAlarms(page, 'Тег');
  const row = page.locator('#table_edit_alarms tr[rec_id]').filter({ has: page.getByRole('cell', { name: /^\/?Авария$/ }) });
  const id = (await row.getAttribute('rec_id'))!;
  const edit = async () => {
    await row.locator('td.edit').last().click();
    const form = page.locator('#form_edit_alarm:visible');
    await expect(form).toBeVisible();
    return form;
  };
  const form = await edit();
  for (const [name, value] of Object.entries(fields)) {
    const input = form.locator(`#${name}`);
    if (typeof value === 'boolean') {
      if (await input.isChecked() !== value) await input.locator('..').locator('span').click();
    } else await input.fill(value);
  }
  const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_alarm/${id}/` && r.request().method() === 'POST');
  await form.locator('#form_ok').click();
  expect((await (await saved).json()).error).toBeFalsy();
  const fresh = await edit();
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value === 'boolean') await expect(fresh.locator(`#${name}`)).toBeChecked({ checked: value });
    else await expect(fresh.locator(`#${name}`)).toHaveValue(value);
  }
  await fresh.locator('#form_cancel').click();
  await page.locator('#form_edit_alarms_from_tag:visible #form_cancel').click();
  return id;
}

async function observeStatus(page: Page, id: string) {
  const table = page.locator('#table_alarms');
  type Sample = { time: number; status: string };
  type Probe = HTMLElement & { alarmObservation?: { observer: MutationObserver; values: Sample[] } };
  await table.evaluate((node, id) => {
    const values: Sample[] = [];
    const sample = () => values.push({ time: performance.now(), status: node.querySelector(`tr[id="${id}"]`)?.getAttribute('status') ?? 'none' });
    const observer = new MutationObserver(sample);
    observer.observe(node, { childList: true, subtree: true, attributes: true, attributeFilter: ['status'] });
    sample();
    (node as Probe).alarmObservation = { observer, values };
  }, id);
  return {
    read: () => table.evaluate(node => (node as Probe).alarmObservation!.values),
    stop: () => table.evaluate(node => {
      (node as Probe).alarmObservation?.observer.disconnect();
      delete (node as Probe).alarmObservation;
    }),
  };
}

async function unchanged(page: Page, id: string, expected: string, action: () => Promise<void>, duration: number) {
  const observation = await observeStatus(page, id);
  try {
    await action();
    await page.waitForTimeout(duration);
    const values = await observation.read();
    await test.info().attach('Наблюдение статуса своей аварии', { body: JSON.stringify({ alarmId: id, expected, values, clock: 'Browser performance.now()' }), contentType: 'application/json' });
    expect(values.length).toBeGreaterThan(0);
    expect(values.filter(value => value.status !== expected), 'Своя авария сохраняет состояние на всём интервале наблюдения').toEqual([]);
  } finally { await observation.stop(); }
}

async function timedWrite(page: Page, value: number) {
  const tags = newRecoveryJournal().read().resources.filter(resource => resource.kind === 'tag');
  expect(tags).toHaveLength(1);
  const response = page.waitForResponse(r => new URL(r.url()).pathname === `/set_value_tag/${tags[0].id}/` && r.request().method() === 'POST');
  await setTagValue(page, 'Тег', value);
  const saved = await response;
  expect(saved.ok()).toBe(true);
  expect(JSON.parse(saved.request().postData()!).value).toBe(String(value));
  await saved.finished();
  return page.evaluate(url => {
    const entry = performance.getEntriesByName(url).filter(entry => entry.entryType === 'resource').at(-1);
    if (!entry) throw new Error('Нет браузерной отметки фактического запроса записи');
    return entry.startTime;
  }, saved.url());
}

async function delayed(page: Page, id: string, status: string, seconds: number, action: () => Promise<number>) {
  const observation = await observeStatus(page, id);
  try {
    const sentAt = await action();
    await expect(page.locator(`#table_alarms tr[id="${id}"]`)).toHaveAttribute('status', status, { timeout: seconds * 1000 + 8000 });
    const values = await observation.read();
    const transition = values.find(value => value.status === status && value.time >= sentAt);
    await test.info().attach('Измеренная задержка своей аварии', { body: JSON.stringify({ alarmId: id, seconds, sentAt, transition, values, clock: 'Browser performance.now(); ResourceTiming startTime' }), contentType: 'application/json' });
    expect(values.filter(value => value.status === status && value.time < sentAt), 'До последнего переключения целевой статус не появляется').toEqual([]);
    expect(transition).toBeDefined();
    expect(transition!.time - sentAt, 'Новый полный интервал от реального запроса записи с допуском 1 с').toBeGreaterThanOrEqual(seconds * 1000 - 1000);
  } finally { await observation.stop(); }
}

test('Задержка срабатывания отсекает короткий импульс', { tag: ['@alarm', '@alm06', '@base', '@case-0171'] }, async ({ page }) => {
  test.setTimeout(300_000);
  await prepareThresholdAlarm(page);
  const id = await configure(page, { delay_triggering: '4', delay_triggering_out: '0' });
  const seen = await alarmEventIds(page);
  const row = page.locator(`#table_alarms tr[id="${id}"]`);
  await test.step('Короткий импульс не создаёт аварию', async () => {
    await unchanged(page, id, 'none', async () => {
      const start = await timedWrite(page, 101);
      await page.waitForTimeout(1000);
      const end = await timedWrite(page, 0);
      expect(end - start, 'Короткий импульс должен закончиться до задержки, с запасом 1 с').toBeLessThan(3000);
    }, 5000);
    await expect(page.locator(`#table_events tr[alarm_id="${id}"][event_id]`)).toHaveCount(0);
  });
  await test.step('Непрерывное условие создаёт отложенную аварию', async () => {
    await delayed(page, id, '1', 4, () => timedWrite(page, 101));
    await expect(row).toHaveAttribute('status', '1', { timeout: 10_000 });
    await expectNewAlarmEvent(page, seen, id, 'Сработала авария. v=101', 'ev_alert');
    await setTagValue(page, 'Тег', 0);
    await expect(row).toHaveAttribute('status', '2');
  });
});

test('Возврат причины аварии сбрасывает задержку снятия', { tag: ['@alarm', '@alm07', '@base', '@case-0172'] }, async ({ page }) => {
  test.setTimeout(300_000);
  await prepareThresholdAlarm(page);
  const id = await configure(page, { delay_triggering: '0', delay_triggering_out: '4' });
  const seen = await alarmEventIds(page);
  const row = page.locator(`#table_alarms tr[id="${id}"]`);
  await setTagValue(page, 'Тег', 101);
  await expect(row).toHaveAttribute('status', '1');
  await expectNewAlarmEvent(page, seen, id, 'Сработала авария. v=101', 'ev_alert');
  await delayed(page, id, '2', 4, async () => {
    const first = await timedWrite(page, 0);
    await page.waitForTimeout(2000);
    const returned = await timedWrite(page, 101);
    expect(returned - first, 'Первый нормальный отрезок должен закончиться до задержки, с запасом 1 с').toBeLessThan(3000);
    await page.waitForTimeout(2000);
    return timedWrite(page, 0);
  });
  await expect(row).toHaveAttribute('status', '2', { timeout: 10_000 });
  await expectNewAlarmEvent(page, seen, id, 'Авария устранена. v=0', 'ev_check');
  await expect(page.locator(`#table_events tr[alarm_id="${id}"]`).filter({ has: page.locator('td.ev_check') })).toHaveCount(1);
});

test('Выключенная авария не срабатывает до включения', { tag: ['@alarm', '@alm08', '@base', '@case-0173'] }, async ({ page }) => {
  await prepareThresholdAlarm(page);
  const id = await configure(page, { enabled: false });
  const seen = await alarmEventIds(page);
  await unchanged(page, id, 'none', () => setTagValue(page, 'Тег', 101), 2000);
  await expect(page.locator(`#table_events tr[alarm_id="${id}"][event_id]`)).toHaveCount(0);
  await setTagValue(page, 'Тег', 0);
  expect(await configure(page, { enabled: true })).toBe(id);
  await setTagValue(page, 'Тег', 101);
  await expect(page.locator(`#table_alarms tr[id="${id}"]`)).toHaveAttribute('status', '1');
  await expectNewAlarmEvent(page, seen, id, 'Сработала авария. v=101', 'ev_alert');
});

test('Новый порог применяется к активной аварии', { tag: ['@alarm', '@alm09', '@base', '@case-0174'] }, async ({ page }, info) => {
  await prepareThresholdAlarm(page);
  const id = await configure(page, { delay_triggering: '0', delay_triggering_out: '0' });
  const seen = await alarmEventIds(page);
  const row = page.locator(`#table_alarms tr[id="${id}"]`);
  await setTagValue(page, 'Тег', 101);
  await expect(row).toHaveAttribute('status', '1');
  await expectNewAlarmEvent(page, seen, id, 'Сработала авария. v=101', 'ev_alert');
  await openTagAlarms(page, 'Тег');
  const config = page.locator(`#table_edit_alarms tr[rec_id="${id}"]`);
  const edit = async () => {
    await config.locator('td.alarm').first().click();
    const form = page.locator('#form_edit_if_alarm:visible');
    await expect(form.locator('.fields .div_tr')).toHaveCount(1);
    return form;
  };
  const form = await edit();
  await expect(form.locator('.fields select')).toHaveValue('more');
  await form.locator('.fields input').fill('200');
  const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_if_alarm/${id}/`);
  await form.locator('#form_ok').click();
  expect((await (await saved).json()).error).toBeFalsy();
  const fresh = await edit();
  await expect(fresh.locator('.fields select')).toHaveValue('more');
  await expect(fresh.locator('.fields input')).toHaveValue('200');
  await fresh.locator('#form_cancel').click();
  await page.locator('#form_edit_alarms_from_tag:visible #form_cancel').click();
  await info.attach('Состояние после сохранения порога', { body: JSON.stringify({ alarmId: id, status: await row.getAttribute('status') }), contentType: 'application/json' });
  await setTagValue(page, 'Тег', 102);
  await expect(row).toHaveAttribute('status', '2');
  await expectNewAlarmEvent(page, seen, id, 'Авария устранена.', 'ev_check');
  const cleared = page.locator(`#table_events tr[alarm_id="${id}"]`).filter({ has: page.locator('td.ev_check') });
  await expect(cleared).toHaveCount(1);
  await expect(cleared).toContainText(/v=10[12]/);
  await setTagValue(page, 'Тег', 201);
  await expect(row).toHaveAttribute('status', '1');
  await expectNewAlarmEvent(page, seen, id, 'Сработала авария. v=201', 'ev_alert');
  await expect(page.locator(`#table_events tr[alarm_id="${id}"]`).filter({ has: page.locator('td.ev_alert') })).toHaveCount(2);
});
