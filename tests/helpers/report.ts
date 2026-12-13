import type { Page, TestInfo } from '@playwright/test';
import { expect } from '@playwright/test';
import { deleteMenuLink, ensureMenuLink } from './menu';
import { requireOwned, saveOwned } from './owned';
import { closeMessage, chooseTag, deleteVirtualDeviceIfPresent, ensureVirtualDevice, ensureVirtualTag, openDeviceTags, openDeviceTree, openProject, projectName, setTagValue, waitForIdle } from './scada';
import { viewRow } from './view';
import { newRecoveryJournal } from './recovery';
import { resourceRows } from './resource-capture';
import { bootstrapData } from './bootstrap-data';
import { readFileSync } from 'node:fs';
import { containsReportValues } from './report-excel';

export type OwnReport = { id: string; name: string; deviceId: string; menuId: string; tags: { id: string; name: string; rowId: string }[] };
type Cleanup = (action: () => Promise<void>) => void;

export async function openReports(page: Page) {
  await waitForIdle(page);
  const response = page.waitForResponse(r => new URL(r.url()).pathname === '/edit_reports/' && r.ok());
  await page.locator('#panel_right [title="Отчеты"]').click();
  await (await response).finished();
  await waitForIdle(page);
}

export async function editReport(page: Page, report: OwnReport) {
  await openReports(page);
  const row = page.locator(`#table_option tr[rec_id="${report.id}"]`);
  await requireOwned(page, row);
  await row.locator('td.edit[onclick^="os.reports.edit("]').click();
  const form = page.locator('#form_edit_report:visible');
  await expect(form).toBeVisible();
  return form;
}

export async function configureReport(page: Page, report: OwnReport, fields: Record<string, string>) {
  const form = await editReport(page, report);
  for (const [id, value] of Object.entries(fields)) {
    const input = form.locator(`#${id}`);
    if (await input.evaluate(node => node.tagName === 'SELECT')) await input.selectOption(value);
    else await input.fill(value);
  }
  const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_report/${report.id}/` && r.request().method() === 'POST');
  await form.locator('#form_ok').click();
  expect((await (await saved).json()).error).toBeFalsy();
  const fresh = await editReport(page, report);
  for (const [id, value] of Object.entries(fields)) await expect(fresh.locator(`#${id}`)).toHaveValue(value);
  await fresh.locator('#form_cancel').click();
}

export async function createReportData(page: Page, onCleanup: Cleanup, info: TestInfo, periods = [1000]) {
  const report: OwnReport = { id: '', name: 'Отчёт', deviceId: '', menuId: '', tags: [] };
  const openTags = async () => {
    await openReports(page);
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/edit_report_tags/${report.id}/` && r.ok());
    await page.locator(`#table_option tr[rec_id="${report.id}"] td.tag2`).click();
    await (await loaded).finished();
  };
  onCleanup(async () => {
    if (info.status !== info.expectedStatus) {
      const path = info.outputPath('Отчёт перед очисткой.png');
      await page.screenshot({ path, timeout: 3000 });
      await info.attach('Отчёт перед очисткой', { path, contentType: 'image/png' });
    }
    const state = newRecoveryJournal().read();
    const files = [...state.pending, ...state.resources].filter(resource => resource.kind === 'report_created' && resource.parent === report.id);
    expect(files, 'Сначала подтверждаем и удаляем созданные файлы; исходный отчёт при неясном результате сохраняем').toHaveLength(0);
    await page.goto('/');
    await openProject(page, projectName);
    await closeMessage(page);
    if (report.menuId) await deleteMenuLink(page, page.locator(`.devices_tree_title[item_id="${report.menuId}"]`));
    if (report.id) {
      await openTags();
      for (const tag of report.tags.filter(tag => tag.rowId)) {
        const row = page.locator(`#table_option tr[rec_id="${tag.rowId}"]`);
        if (await row.count()) {
          const removed = page.waitForResponse(r => new URL(r.url()).pathname === `/delete_report_tag/${tag.rowId}/`);
          await row.locator('td.delete').click();
          const confirm = page.locator('#my_confirm:visible');
          if (await confirm.isVisible()) await confirm.locator('#btn_ok_confirm').click();
          expect((await (await removed).json()).error).toBeFalsy();
        }
        await openTags();
        await expect(row).toHaveCount(0);
      }
      await expect(page.locator('#table_option tr[rec_id]'), 'Чужие привязки не удаляем').toHaveCount(0);
      await openReports(page);
      const row = page.locator(`#table_option tr[rec_id="${report.id}"]`);
      await requireOwned(page, row);
      const removed = page.waitForResponse(r => new URL(r.url()).pathname === '/delete_report/' && r.request().method() === 'POST');
      await row.locator('td.delete').click();
      await page.locator('#my_confirm:visible #btn_ok_confirm').click();
      expect((await (await removed).json()).error).toBeFalsy();
      await openReports(page);
      await expect(row).toHaveCount(0);
    }
    if (report.deviceId) {
      await openDeviceTree(page);
      const row = page.locator(`.devices_tree_title[node_id="${report.deviceId}"]`);
      await expect(row).toHaveText('Устройство');
      await deleteVirtualDeviceIfPresent(page, 'Устройство');
      await openDeviceTree(page);
      await expect(row).toHaveCount(0);
    }
  });
  await openDeviceTree(page);
  await ensureVirtualDevice(page, 'Устройство', id => { report.deviceId = id; });
  await openDeviceTags(page, 'Устройство');
  for (let index = 0; index < periods.length; index++) {
    const name = index ? `Тег ${index + 1}` : 'Тег';
    const row = await ensureVirtualTag(page, { id: index + 2, name, type: 'Float', trend: periods[index] });
    const id = (await row.getAttribute('rec_id'))!;
    report.tags.push({ id, name, rowId: '' });
    await expect(row.locator('td[id^="v"]')).toHaveText('0');
    await row.locator('td.edit').click();
    const form = page.locator('#form_edit_tag:visible');
    await expect(form.locator('#period_trend')).toHaveValue(String(periods[index]));
    await form.locator('#unit').fill('м');
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_tag/${id}/` && r.request().method() === 'POST');
    await form.locator('#form_ok').click();
    expect((await (await saved).json()).error).toBeFalsy();
  }
  await openReports(page);
  await expect(viewRow(page, report.name)).toHaveCount(0);
  await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click();
  const form = page.locator('#form_edit_report:visible');
  await form.locator('#name').fill(report.name);
  if (!await form.locator('#is_default_param').isChecked()) await form.locator('#is_default_param').locator('..').locator('span').click();
  for (const [id, value] of Object.entries({ default_type_out: '1', default_last_period: '60', default_type_sort: '1', default_type_value: '1', default_type_dt: '1' })) await form.locator(`#${id}`).selectOption(value);
  report.id = await saveOwned(page, '/save_report/', 'report_id', () => form.locator('#form_ok').click());
  for (const tag of report.tags) {
    await openTags();
    await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click();
    const form = page.locator('#form_edit_report_tag:visible');
    await chooseTag(page, form.locator('.select_tag_tree'), 'Устройство', tag.name);
    await form.locator('#name_report_tag').fill(tag.name);
    const saved = page.waitForResponse(r => new URL(r.url()).pathname.startsWith('/save_report_tag/') && r.request().method() === 'POST');
    await form.locator('#form_ok').click();
    const result = await (await saved).json();
    expect(result.error).toBeFalsy();
    expect(Number.isSafeInteger(result.report_tag_id) && result.report_tag_id > 0).toBe(true);
    tag.rowId = String(result.report_tag_id);
  }
  await ensureMenuLink(page, 'Ссылка', report.name, id => { report.menuId = id; });
  return report;
}

export async function showReport(page: Page, report: OwnReport) {
  const created = page.waitForResponse(r => new URL(r.url()).pathname === `/create_report/${report.id}/` && r.request().method() === 'POST');
  await page.locator('#menu_main').getByText('Ссылка', { exact: true }).click();
  const response = await created;
  expect(response.ok()).toBe(true);
  await response.finished();
  await expect(page.locator('#panel_main2 table').first()).toBeVisible();
  return response;
}

export async function openCreatedReports(page: Page) {
  await openReports(page);
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/reports_created/' && r.ok());
  await page.locator('#header_main [onclick="os.reports.created.list()"]', { hasText: 'Созданные' }).click();
  await (await loaded).finished();
  await waitForIdle(page);
}

export async function downloadReportFile(page: Page, id: string) {
  await openCreatedReports(page);
  const row = page.locator(`#table_option tr[rec_id="${id}"]`);
  await expect(row.locator('td.upload')).toBeVisible({ timeout: 30_000 });
  const download = page.waitForEvent('download');
  await row.locator('td.upload').click();
  const file = await download;
  expect(await file.failure()).toBeNull();
  return readFileSync((await file.path())!);
}

export async function createExcelReport(page: Page, report: OwnReport, onCreated: (id: string) => void, info: TestInfo, expected: { time: string; value: number }[]) {
  const journal = newRecoveryJournal();
  const parent = journal.read().resources.find(resource => resource.kind === 'report' && resource.id === report.id);
  if (!parent?.projectId) throw new Error('В журнале нет собственного отчёта и его проекта');
  const metadata = { parent: report.id, projectId: parent.projectId, name: report.name };
  const before = await resourceRows(page.context(), bootstrapData.baseURL, { kind: 'report_created', ...metadata });
  const token = journal.begin('report_created', before.map(row => row.id), metadata);
  const created = page.waitForResponse(r => new URL(r.url()).pathname === `/create_report/${report.id}/` && r.request().method() === 'POST');
  await page.locator('#menu_main').getByText('Ссылка', { exact: true }).click();
  const response = await created;
  const result = await response.json();
  if (result.error) journal.cancel(token);
  expect(response.ok()).toBe(true);
  expect(result.error).toBeFalsy();
  const notice = page.locator('#div_msg.msg_alert:visible');
  if (await notice.isVisible()) {
    await expect(notice).toContainText('Начато создание отчета');
    await notice.locator('.msg_close').click();
  }
  await openCreatedReports(page);
  const rows = await page.locator('#table_option tr[rec_id]').evaluateAll(rows => rows.map(row => ({ id: row.getAttribute('rec_id')!, cells: [...row.querySelectorAll('td')].map(cell => cell.textContent?.trim() || '') })));
  const candidates = rows.filter(row => !before.some(old => old.id === row.id) && row.cells.includes(report.name));
  const own: { id: string; bytes: Buffer }[] = [];
  for (const candidate of candidates) {
    const bytes = await downloadReportFile(page, candidate.id);
    if (containsReportValues(bytes, report.tags[0].name, expected)) own.push({ id: candidate.id, bytes });
  }
  await info.attach('Подтверждение созданного файла', { body: JSON.stringify({ reportId: report.id, before: before.map(row => row.id), candidates: candidates.map(row => row.id), matched: own.map(row => row.id), expected, result }), contentType: 'application/json' });
  // shortcut: экспорт тех же собственных данных другим клиентом неотличим; заменить корреляцию после появления server request ID.
  expect(own, 'Один новый файл с двумя точными контрольными значениями и временем своего тега').toHaveLength(1);
  journal.confirm(token, own[0].id);
  onCreated(own[0].id);
  return own[0];
}

export async function writeReportValue(page: Page, tag: string, value: number) {
  await openDeviceTree(page);
  await openDeviceTags(page, 'Устройство');
  await setTagValue(page, tag, value);
}

