import { expect, test } from './helpers/test';
import { dateText, selectDate } from './helpers/report-calendar';
import { configureReport, createReportData, editReport, writeReportValue } from './helpers/report';
import { ensureProject, openProject, projectName, signIn } from './helpers/scada';

type Row = { time: number; value: number; text: string };

// Время здесь — координата календаря отчёта, а не утверждение о его часовом поясе.
function displayTime(text: string) {
  const match = /^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})$/.exec(text);
  expect(match, 'Строка архива содержит дату и время').not.toBeNull();
  const [, day, month, year, hour, minute, second, ms] = match!.map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, second, ms);
}

test.use({ actionTimeout: 10_000, recoveryKinds: ['device', 'tag', 'report', 'report_tag', 'menu_item'] });

test('Фиксированный, относительный и пустой периоды отчёта', { tag: ['@reports', '@rpt06', '@base', '@case-0158'] }, async ({ page, onCleanup }, info) => {
  test.setTimeout(150_000);
  await signIn(page);
  await ensureProject(page, projectName);
  await openProject(page, projectName);
  const report = await createReportData(page, onCleanup, info);
  const evidence: unknown[] = [];
  const generate = async (): Promise<Row[]> => {
    const [previous] = await page.locator('#data_report').elementHandles();
    try {
      const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/create_report/${report.id}/` && r.request().method() === 'POST');
      await page.locator('#menu_main').getByText('Ссылка', { exact: true }).click();
      const response = await loaded;
      expect(response.ok()).toBe(true);
      await response.finished();
      if (previous) await expect.poll(() => previous.evaluate(node => node.isConnected), { message: 'Отображён новый результат формирования' }).toBe(false);
      await expect(page.locator('#header_main')).toContainText(report.name);
      await expect(page.locator('#data_report')).toBeAttached();
      const values = await page.locator(`#data_report #table_archive_tag${report.tags[0].rowId} tr:not([id])`).evaluateAll(rows => rows.map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent?.trim() || '')));
      return values.filter(row => row.length === 2).map(([time, value]) => {
        expect(value, 'Архив содержит числовое значение с единицей м').toMatch(/^\d+м$/);
        return { time: displayTime(time), value: Number(value.slice(0, -1)), text: time };
      });
    } finally { await previous?.dispose(); }
  };
  const fixedPeriod = async (start: number, end: number) => {
    const form = await editReport(page, report);
    await form.locator('#default_type_dt').selectOption('2');
    await selectDate(page, form, 'default_start_dt', start);
    await selectDate(page, form, 'default_end_dt', end);
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_report/${report.id}/` && r.request().method() === 'POST');
    await form.locator('#form_ok').click();
    const response = await saved;
    expect(response.ok()).toBe(true);
    expect((await response.json()).error).toBeFalsy();
    const fresh = await editReport(page, report);
    await expect(fresh.locator('#default_type_dt')).toHaveValue('2');
    for (const [id, value] of [['default_start_dt', start], ['default_end_dt', end]] as const) await expect(fresh.locator(`#${id}`)).toHaveValue(dateText(new Date(value)));
    await fresh.locator('#form_cancel').click();
  };
  let inside: Row | undefined;
  let rows: Row[] = [];
  await test.step('Записать значения до и внутри будущего диапазона', async () => {
    await writeReportValue(page, 'Тег', 11);
    await expect.poll(async () => (await generate()).some(row => row.value === 11), { timeout: 15_000 }).toBe(true);
    await writeReportValue(page, 'Тег', 22);
    await expect.poll(async () => {
      rows = await generate();
      const before = rows.filter(row => row.value === 11);
      inside = rows.find(row => row.value === 22 && row.time > Math.max(...before.map(row => row.time)) + 2000);
      return before.length > 0 && !!inside;
    }, { timeout: 15_000 }).toBe(true);
  });
  const start = Math.floor(inside!.time / 1000) * 1000 - 1000;
  const end = start + 2000;
  const checkFixed = async () => {
    const result = await generate();
    expect(result.length).toBeGreaterThan(0);
    expect(result).toContainEqual(inside);
    expect(result.every(row => row.value === 22 && row.time >= start && row.time <= end), 'Только строки выбранного диапазона, без раннего11 и позднего33').toBe(true);
    evidence.push({ mode: 'fixed', start: dateText(new Date(start)), end: dateText(new Date(end)), rows: result });
  };
  await test.step('Сохранить фиксированный период и исключить ранние значения', async () => {
    await fixedPeriod(start, end);
    await checkFixed();
  });
  await test.step('Подтвердить позднее значение в коротком относительном периоде', async () => {
    await writeReportValue(page, 'Тег', 33);
    await configureReport(page, report, { default_type_dt: '1', default_last_period: '5' });
    await expect.poll(async () => {
      rows = await generate();
      return rows.length > 0 && rows.every(row => row.value === 33 && row.time > end);
    }, { timeout: 15_000 }).toBe(true);
    const times = rows.map(row => row.time);
    expect(Math.max(...times) - Math.min(...times)).toBeLessThanOrEqual(5000);
    evidence.push({ mode: 'last5s', rows });
    await fixedPeriod(start, end);
    await checkFixed();
  });
  await test.step('Выбрать пустой интервал без прежних строк', async () => {
    const yesterday = new Date(start);
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    yesterday.setUTCHours(12, 0, 0, 0);
    await fixedPeriod(yesterday.getTime(), yesterday.getTime() + 60_000);
    expect(await generate()).toEqual([]);
    const path = info.outputPath('Пустой период отчёта.png');
    await page.screenshot({ path });
    await info.attach('Пустой период', { path, contentType: 'image/png' });
    evidence.push({ mode: 'empty', start: dateText(yesterday), text: await page.locator('#data_report').innerText() });
  });
  await test.step('Вернуться к последней минуте', async () => {
    await configureReport(page, report, { default_type_dt: '1', default_last_period: '60' });
    rows = await generate();
    expect(rows.some(row => row.value === 33)).toBe(true);
    expect(rows, 'Минутный период возвращает прежнюю точку22, уже отсутствующую в последних5с').toContainEqual(inside);
    const times = rows.map(row => row.time);
    expect(Math.max(...times) - inside!.time).toBeGreaterThan(5000);
    expect(Math.max(...times) - inside!.time).toBeLessThan(60_000);
    expect(Math.max(...times) - Math.min(...times)).toBeLessThanOrEqual(60_000);
    evidence.push({ mode: 'last60s', rows });
  });
  await info.attach('Периоды и архивные строки', { body: JSON.stringify({ reportId: report.id, tag: report.tags[0], evidence }), contentType: 'application/json' });
});
