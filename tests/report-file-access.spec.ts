import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from './helpers/test';
import { configureReport, createExcelReport, createReportData, openCreatedReports, openReports, showReport, writeReportValue } from './helpers/report';
import { setObjectAccess } from './helpers/access';
import { openMenuEditor } from './helpers/menu';
import { setPermissionRights } from './helpers/permissions';
import { openProject, projectName, signIn, signInAsAdmin, waitForIdle } from './helpers/scada';

test.use({ isolatedUser: true, actionTimeout: 10_000, recoveryKinds: ['device', 'tag', 'report', 'report_tag', 'menu_item', 'report_created'] });

test('Отзыв доступа закрывает готовый файл отчёта', { tag: ['@reports', '@rpt09', '@access', '@base', '@case-0162'] }, async ({ page, browser, permissionData, onCleanup }, info) => {
  test.setTimeout(180_000);
  if (!permissionData) throw new Error('Не создан временный пользователь');
  await signInAsAdmin(page);
  await openProject(page, projectName);
  const report = await createReportData(page, onCleanup, info);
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
  const expected: { time: string; value: number }[] = [];
  for (const value of [randomInt(1000, 2 ** 23), randomInt(2 ** 23, 2 ** 24)]) {
    await writeReportValue(page, 'Тег', value);
    await expect.poll(async () => {
      await showReport(page, report);
      return page.locator('#data_report').getByRole('cell', { name: `${value}м`, exact: true }).count();
    }, { timeout: 15_000 }).toBeGreaterThan(0);
    const cell = page.locator('#data_report').getByRole('cell', { name: `${value}м`, exact: true }).first();
    expected.push({ time: (await cell.locator('..').locator('td').first().innerText()).trim(), value });
  }
  await configureReport(page, report, { default_type_out: '2' });
  const file = await createExcelReport(page, report, id => files.push(id), info, expected);
  await configureReport(page, report, { default_type_out: '1' });
  await openMenuEditor(page);
  await setObjectAccess(page, page.locator(`.devices_tree_title[item_id="${report.menuId}"]`), 'menu', 'user', true);
  await setPermissionRights(page, permissionData, 'group', []);
  await openReports(page);
  const row = page.locator(`#table_option tr[rec_id="${report.id}"]`);
  await setObjectAccess(page, row, 'report', 'group', false);
  await setObjectAccess(page, row, 'report', 'user', true);
  const configUrl = new URL(`/edit_report/${report.id}/`, page.url());
  configUrl.searchParams.set('project_id', permissionData.ids.project);
  const adminConfig = await page.request.get(configUrl.href);
  expect(adminConfig.ok()).toBe(true);
  expect(await adminConfig.text()).toContain('id="default_type_value"');
  const context = await browser.newContext({ baseURL: new URL(page.url()).origin, ignoreHTTPSErrors: true });
  const user = await context.newPage();
  onCleanup(async () => {
    try {
      if (info.status !== info.expectedStatus) {
        const path = info.outputPath('Доступ к файлу перед очисткой.png');
        await user.screenshot({ path, timeout: 3000 });
        await info.attach('Доступ к файлу перед очисткой', { path, contentType: 'image/png' });
      }
    } finally { await context.close(); }
  });
  await signIn(user, permissionData);
  await openProject(user, projectName);
  await expect(user.locator('#panel_right [title="Отчеты"]')).toBeHidden();
  await showReport(user, report);
  const loaded = user.waitForResponse(r => new URL(r.url()).pathname === '/reports_created/' && r.ok());
  await user.locator('#header_main [onclick="os.reports.created.list()"]', { hasText: 'Созданные отчеты Excel' }).click();
  await (await loaded).finished();
  await waitForIdle(user);
  const ownFile = user.locator(`#table_option tr[rec_id="${file.id}"]`);
  await expect(ownFile).toContainText(report.name);
  const downloading = user.waitForEvent('download');
  await ownFile.locator('td.upload').click();
  const download = await downloading;
  expect(await download.failure()).toBeNull();
  expect(readFileSync((await download.path())!).equals(file.bytes), 'Разрешённому пользователю доступен тот же готовый файл').toBe(true);
  const downloadUrl = download.url();
  expect(new URL(downloadUrl).pathname).toBe(`/open_report_excel/${file.id}/`);
  const deniedConfig = await user.request.get(configUrl.href, { maxRedirects: 0 });
  expect([403, 404], 'Без права редактора нельзя читать конфигурацию').toContain(deniedConfig.status());
  await openReports(page);
  await setObjectAccess(page, row, 'report', 'user', false);
  await user.goto('/');
  await expect(user.locator('#logout')).toBeVisible();
  await openProject(user, projectName);
  await expect(user.locator('#prjName')).toContainText(projectName);
  await expect(user.locator('#menu_main').getByText('Ссылка', { exact: true })).toBeVisible();
  const rejected = await user.request.get(downloadUrl, { maxRedirects: 0 });
  expect([403, 404], 'Отзыв ACL закрывает скачивание в уже открытой сессии').toContain(rejected.status());
  expect((await rejected.body()).equals(file.bytes)).toBe(false);
  await setObjectAccess(page, row, 'report', 'group', true);
  const groupFile = await user.request.get(downloadUrl, { maxRedirects: 0 });
  expect(groupFile.ok(), 'Групповой ACL также открывает свой готовый файл').toBe(true);
  expect((await groupFile.body()).equals(file.bytes)).toBe(true);
  await setObjectAccess(page, row, 'report', 'group', false);
  const groupRevoked = await user.request.get(downloadUrl, { maxRedirects: 0 });
  expect([403, 404], 'Отзыв последнего группового ACL закрывает файл').toContain(groupRevoked.status());
  await user.goto('/');
  await expect(user.locator('#logout')).toBeVisible();
  await openProject(user, projectName);
  await info.attach('Доступ к готовому файлу', { body: JSON.stringify({ reportId: report.id, fileId: file.id, configStatus: deniedConfig.status(), revokedStatus: rejected.status(), groupStatus: groupFile.status(), groupRevokedStatus: groupRevoked.status() }), contentType: 'application/json' });
});
