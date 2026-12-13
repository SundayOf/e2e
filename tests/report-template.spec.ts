import * as XLSX from 'xlsx';
import { randomInt } from 'node:crypto';
import { expect, test } from './helpers/test';
import { configureReport, createExcelReport, createReportData, openCreatedReports, openReports, showReport, writeReportValue } from './helpers/report';
import { requireOwned, saveOwned } from './helpers/owned';
import { openProject, projectName, signInAsAdmin, waitForIdle } from './helpers/scada';

test.use({ actionTimeout: 10_000, recoveryKinds: ['device', 'tag', 'report', 'report_tag', 'menu_item', 'report_created', 'template'] });

test('Переименованный отчёт применяет загруженный шаблон Excel', { tag: ['@reports', '@rpt02', '@base', '@case-0160'] }, async ({ page, onCleanup }, info) => {
  test.setTimeout(150_000);
  await signInAsAdmin(page);
  await openProject(page, projectName);
  let templateId = '';
  let reportId = '';
  const templates = async () => {
    await openReports(page);
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/edit_templates/' && r.ok());
    await page.locator('#header_main [onclick="os.reports.templates.list()"]', { hasText: 'Шаблоны' }).click();
    await (await loaded).finished();
    await waitForIdle(page);
  };
  onCleanup(async () => {
    if (!templateId) return;
    await openReports(page);
    await expect(page.locator(`#table_option tr[rec_id="${reportId}"]`), 'Сначала удаляем отчёт, связанный с шаблоном').toHaveCount(0);
    await templates();
    const row = page.locator(`#table_option tr[rec_id="${templateId}"]`);
    await requireOwned(page, row);
    const removed = page.waitForResponse(r => new URL(r.url()).pathname === `/delete_template/${templateId}/`);
    await row.locator('td.delete').click();
    await page.locator('#my_confirm:visible #btn_ok_confirm').click();
    expect((await (await removed).json()).error).toBeFalsy();
    await templates();
    await expect(row).toHaveCount(0);
  });
  const report = await createReportData(page, onCleanup, info);
  reportId = report.id;
  const files: string[] = [];
  onCleanup(async () => {
    for (const id of files) {
      await openCreatedReports(page);
      const row = page.locator(`#table_option tr[rec_id="${id}"]`);
      const removed = page.waitForResponse(r => new URL(r.url()).pathname === '/delete_reports_created/' && r.request().method() === 'POST');
      await row.locator('td.delete').click();
      const confirm = page.locator('#my_confirm:visible');
      if (await confirm.isVisible()) await confirm.locator('#btn_ok_confirm').click();
      expect((await (await removed).json()).error).toBeFalsy();
      await openCreatedReports(page);
      await expect(row).toHaveCount(0);
    }
  });
  await templates();
  await expect(page.locator('#table_option').getByRole('cell', { name: 'Шаблон', exact: true }), 'Не присваиваем существующий шаблон').toHaveCount(0);
  await page.locator('#header_main [onclick="os.reports.templates.edit(\'\')"]').click();
  const form = page.locator('#form_edit_template:visible');
  await form.locator('#name').fill('Шаблон');
  templateId = await saveOwned(page, '/save_template/', 'template_id', () => form.locator('#form_ok').click());
  await templates();
  const templateRow = page.locator(`#table_option tr[rec_id="${templateId}"]`);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([[], [], [], ['Дата/время', 'Значение, м', 'Шаблон']]), 'Тег');
  const sheet = XLSX.utils.aoa_to_sheet([['Шаблон'], ['Значение']]);
  XLSX.utils.book_append_sheet(workbook, sheet, 'Проверка');
  const bytes = XLSX.write(workbook, { type: 'buffer', bookType: 'biff8' });
  const chooser = page.waitForEvent('filechooser');
  await templateRow.locator('td.download').click();
  const uploaded = page.waitForResponse(r => new URL(r.url()).pathname === `/download_template/${templateId}/` && r.request().method() === 'POST');
  await (await chooser).setFiles({ name: 'Шаблон.xls', mimeType: 'application/vnd.ms-excel', buffer: bytes });
  expect((await (await uploaded).json()).error).toBeFalsy();
  await templates();
  await expect(templateRow.locator('td.upload')).toBeVisible();
  const renamed = 'Отчёт 2';
  await openReports(page);
  await expect(page.locator(`#table_option tr[rec_id]:not([rec_id="${report.id}"])`).filter({ has: page.getByRole('cell', { name: renamed, exact: true }) }), 'Не занимаем чужое имя').toHaveCount(0);
  await configureReport(page, report, { name: renamed, template_id: templateId });
  report.name = renamed;
  const expected: { time: string; value: number }[] = [];
  for (const value of [randomInt(1000, 2 ** 23), randomInt(2 ** 23, 2 ** 24)]) {
    await writeReportValue(page, 'Тег', value);
    await expect.poll(async () => {
      await showReport(page, report);
      return page.locator(`#table_archive_tag${report.tags[0].rowId}`).getByRole('cell', { name: `${value}м`, exact: true }).count();
    }, { timeout: 15_000 }).toBeGreaterThan(0);
    await expect(page.locator('#header_main')).toContainText(renamed);
    const cell = page.locator(`#table_archive_tag${report.tags[0].rowId}`).getByRole('cell', { name: `${value}м`, exact: true }).first();
    expected.push({ time: (await cell.locator('..').locator('td').first().innerText()).trim(), value });
  }
  await configureReport(page, report, { default_type_out: '2' });
  const file = await createExcelReport(page, report, id => files.push(id), info, expected);
  const output = XLSX.read(Buffer.from(file.bytes), { type: 'buffer', cellFormula: true });
  expect(output.SheetNames).toEqual(expect.arrayContaining(['Тег', 'Проверка']));
  expect(output.Sheets['Проверка'].A1.v).toBe('Шаблон');
  expect(output.Sheets['Тег'].A4.v).toBe('Дата/время');
  expect(output.Sheets['Тег'].B4.v).toBe('Значение, м');
  expect(output.Sheets['Тег'].C4.v).toBe('Шаблон');
  await info.attach('Отчёт с шаблоном', { body: file.bytes, contentType: 'application/vnd.ms-excel' });
});
