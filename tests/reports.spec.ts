import { expect, test } from './helpers/test';
import { configureReport, createExcelReport, createReportData, downloadReportFile, openCreatedReports, showReport, writeReportValue } from './helpers/report';
import { createHash, randomInt } from 'node:crypto';
import * as XLSX from 'xlsx';
import { ensureProject, openProject, projectName, signIn, signInAsAdmin, signOut } from './helpers/scada';

test.use({ actionTimeout: 10_000, recoveryKinds: ['device', 'tag', 'report', 'report_tag', 'menu_item', 'report_created'] });
test.beforeEach(async ({ page }) => {
  await signIn(page);
  await ensureProject(page, projectName);
  await openProject(page, projectName);
});

test('Excel сохраняет данные ранее сформированного отчёта', { tag: ['@reports', '@rpt04', '@rpt08', '@base', '@case-0157'] }, async ({ page, onCleanup }, info) => {
  test.setTimeout(150_000);
  await signOut(page);
  await signInAsAdmin(page);
  await openProject(page, projectName);
  const report = await createReportData(page, onCleanup, info);
  const files: string[] = [];
  onCleanup(async () => {
    for (const id of files) {
      await openCreatedReports(page);
      const row = page.locator(`#table_option tr[rec_id="${id}"]`);
      if (await row.count()) {
        const removed = page.waitForResponse(r => new URL(r.url()).pathname === '/delete_reports_created/' && r.request().method() === 'POST');
        await row.locator('td.delete').click();
        const confirm = page.locator('#my_confirm:visible');
        if (await confirm.isVisible()) await confirm.locator('#btn_ok_confirm').click();
        expect((await (await removed).json()).error).toBeFalsy();
      }
      await openCreatedReports(page);
      await expect(row).toHaveCount(0);
    }
  });
  const expected: { time: string; value: number }[] = [];
  for (const value of [randomInt(1000, 2 ** 23), randomInt(2 ** 23, 2 ** 24)]) {
    await writeReportValue(page, 'Тег', value);
    await expect.poll(async () => {
      await showReport(page, report);
      return page.locator('#panel_main2').getByRole('cell', { name: `${value}м`, exact: true }).count();
    }, { timeout: 15_000 }).toBeGreaterThan(0);
    const cell = page.locator(`#table_archive_tag${report.tags[0].rowId}`).getByRole('cell', { name: `${value}м`, exact: true }).first();
    expected.push({ time: (await cell.locator('..').locator('td').first().innerText()).trim(), value });
  }
  const control = expected.slice();
  const screenRows = await page.locator(`#table_archive_tag${report.tags[0].rowId} tr:not([id])`).evaluateAll(rows => rows.map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent?.trim() || '')));
  expected.splice(0, expected.length, ...screenRows.filter(row => row.length === 2 && /^\d+м$/.test(row[1])).map(row => ({ time: row[0], value: Number(row[1].slice(0, -1)) })));
  expect(expected, 'В исходном HTML сохранены обе контрольные точки').toEqual(expect.arrayContaining(control));
  await configureReport(page, report, { default_type_out: '2' });
  const { id: fileId, bytes: original } = await createExcelReport(page, report, id => files.push(id), info, expected);
  const workbook = XLSX.read(Buffer.from(original), { type: 'buffer', cellDates: true });
  const sheets = workbook.SheetNames.map(name => ({ name, rows: XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, defval: null }) }));
  await info.attach('Ячейки Excel', { body: JSON.stringify(sheets), contentType: 'application/json' });
  expect(workbook.SheetNames).toEqual(['Тег']);
  const rows = XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets['Тег'], { header: 1, defval: null });
  const values = new Set(expected.map(point => point.value));
  const dataRows = rows.filter(row => typeof row[0] === 'string' && /^\d{2}\.\d{2}\.\d{4} /.test(row[0]));
  expect(dataRows.length).toBeGreaterThanOrEqual(expected.length);
  expect(dataRows.every(row => typeof row[1] === 'number' && values.has(row[1])), 'В файле нет значений другого тега или периода').toBe(true);
  await writeReportValue(page, 'Тег', 47);
  const again = await downloadReportFile(page, fileId);
  expect(again.equals(original), 'Ранее созданный файл не изменяется после записи нового значения').toBe(true);
  await info.attach('Сравнение скачиваний', { body: JSON.stringify({ fileId, expected, length: original.length,
    originalSha256: createHash('sha256').update(original).digest('hex'), repeatedSha256: createHash('sha256').update(again).digest('hex') }), contentType: 'application/json' });
  await info.attach('Созданный файл Excel', { body: original, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
});

test('Экранный отчёт сохраняет последовательность архивных значений', { tag: ['@reports', '@rpt03', '@base', '@case-0156'] }, async ({ page, onCleanup }, info) => {
  test.setTimeout(120_000);
  const report = await createReportData(page, onCleanup, info);
  for (const value of [11, 22, 44]) await test.step(`Записать ${value} и дождаться архивной строки`, async () => {
    await writeReportValue(page, report.tags[0].name, value);
    await expect.poll(async () => {
      await showReport(page, report);
      return page.locator('#panel_main2').getByRole('cell', { name: `${value}м`, exact: true }).count();
    }, { timeout: 15_000 }).toBeGreaterThan(0);
  });
  const rows = await page.locator('#panel_main2 table tr').evaluateAll(rows => rows.map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent?.trim() || '')));
  await info.attach('Архивные строки отчёта', { body: JSON.stringify({ reportId: report.id, tags: report.tags, rows }), contentType: 'application/json' });
  const values = rows.flatMap(row => row.filter(value => ['11м', '22м', '44м'].includes(value)).map(value => value.slice(0, -1)));
  expect([...new Set(values)]).toEqual(['11', '22', '44']);
  const times = rows.filter(row => row.length === 2 && /м$/.test(row[1])).map(row => {
    const match = /^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})$/.exec(row[0]);
    expect(match, 'Архивная строка содержит дату и время с миллисекундами').not.toBeNull();
    const [, day, month, year, hour, minute, second, ms] = match!.map(Number);
    return Date.UTC(year, month - 1, day, hour, minute, second, ms);
  });
  expect(times.length).toBeGreaterThanOrEqual(3);
  expect(times).toEqual(times.slice().sort((a, b) => a - b));
});

