import type { Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { configureReport, createReportData, editReport, openReports, showReport, writeReportValue, type OwnReport } from './helpers/report';
import { dateText, selectDate } from './helpers/report-calendar';
import { ensureProject, openDeviceTags, openDeviceTree, openProject, projectName, signIn } from './helpers/scada';

function displayTime(text: string) {
  const match = /^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?$/.exec(text);
  expect(match, 'Время архивной точки').not.toBeNull();
  const [, day, month, year, hour, minute, second] = match!.map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, second, Number(match![7] || 0));
}

async function rows(page: Page, report: OwnReport, index: number) {
  const tag = report.tags[index];
  const tab = page.locator(`#data_report label[for="check_tag_${tag.rowId}"]`);
  await expect(tab).toHaveText(tag.name);
  await tab.click();
  await expect(page.locator(`#data_report #check_tag_${tag.rowId}`)).toBeChecked();
  const section = page.locator(`#data_report section[report-tag-id="${tag.rowId}"]`);
  await expect(section).toBeVisible();
  await expect(page.locator('#data_report section[type="list_report_value"]:visible')).toHaveCount(1);
  const more = section.locator(`#other_archive_tag${tag.rowId} td`);
  for (let count = 0; count < 20 && await more.count(); count++) {
    const [old] = await more.elementHandles();
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/get_archive_tag/${tag.id}/` && r.request().method() === 'POST');
    await more.click();
    expect((await loaded).ok()).toBe(true);
    await expect.poll(() => old.evaluate(node => node.isConnected)).toBe(false);
    await old.dispose();
  }
  await expect(more, 'Прочитаны все страницы собственного короткого архива').toHaveCount(0);
  return section.locator('table tr:not([id])').evaluateAll(nodes => nodes.map(node =>
    [...node.querySelectorAll('td')].map(cell => cell.textContent?.trim() || '')).filter(cells => cells.length === 2));
}

test.use({ actionTimeout: 10_000, recoveryKinds: ['device', 'tag', 'report', 'report_tag', 'menu_item'] });

test('Вкладки отчёта и настройка неопределённых значений', { tag: ['@reports', '@rpt07', '@base', '@case-0159'] }, async ({ page, onCleanup }, info) => {
  test.setTimeout(300_000);
  await signIn(page);
  await ensureProject(page, projectName);
  await openProject(page, projectName);
  const report = await createReportData(page, onCleanup, info, [1000, 1000, 0]);
  const values = [[11, 22, 44], [101, 202, 404]];
  for (let point = 0; point < 3; point++) await test.step('Записать разные значения в два тега', async () => {
    for (let index = 0; index < 2; index++) await writeReportValue(page, report.tags[index].name, values[index][point]);
    await expect.poll(async () => {
      await showReport(page, report);
      const first = await rows(page, report, 0);
      const second = await rows(page, report, 1);
      return first.some(row => row[1] === `${values[0][point]}м`)
        && second.some(row => row[1] === `${values[1][point]}м`);
    }, { timeout: 15_000 }).toBe(true);
  });
  const evidence: unknown[] = [];
  for (const index of [0, 2, 1, 2, 0]) await test.step('Переключить вкладку и проверить её строки', async () => {
    const data = await rows(page, report, index);
    evidence.push({ tag: report.tags[index], rows: data });
    if (index === 2) expect(data, 'У тега без архива нет строк соседних вкладок').toEqual([]);
    else {
      const cells = data.map(row => row[1]);
      expect(cells.every(value => ['0м', ...values[index].map(value => `${value}м`)].includes(value)), 'Каждая строка относится к своему источнику').toBe(true);
      expect([...new Set(cells.filter(value => value !== '0м'))]).toEqual(values[index].map(value => `${value}м`));
      expect(data.every(row => /^\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}:\d{2}\.\d{3}$/.test(row[0]))).toBe(true);
    }
  });
  await test.step('Сохранить настройку незарегистрированных значений', async () => {
    await configureReport(page, report, { default_type_value: '3', default_type_period: '1' });
    const setGaps = async (enabled: boolean) => {
      const form = await editReport(page, report);
      const input = form.locator('#enable_null_value');
      if (await input.isChecked() !== enabled) await input.locator('..').locator('span').click();
      const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_report/${report.id}/` && r.request().method() === 'POST');
      await form.locator('#form_ok').click();
      expect((await (await saved).json()).error).toBeFalsy();
      const fresh = await editReport(page, report);
      await expect(fresh.locator('#enable_null_value')).toBeChecked({ checked: enabled });
      await fresh.locator('#form_cancel').click();
      await showReport(page, report);
    };
    await setGaps(true);
    const sliceRows = async () => page.locator('#data_report #table_report tr').evaluateAll(nodes => nodes.map(node =>
      [...node.querySelectorAll('td')].map(cell => cell.textContent?.trim() || '')).filter(row => row.length > 0));
    const checkColumns = (data: string[][]) => {
      for (const row of data) {
        expect(row, 'Каждая строка содержит время и три отдельных столбца').toHaveLength(4);
        expect(row[3], 'Незарегистрированный тег не получает чужие числа или ноль').toBe('');
        for (let index = 0; index < 2; index++) if (row[index + 1] !== '') {
          expect([0, ...values[index]].some(value => Math.abs(Number(row[index + 1]) - value) < 1e-8), 'Числа остаются в столбце своего тега').toBe(true);
        }
      }
    };
    await expect(page.locator('#data_report #table_report th')).toHaveText(['Дата/время', 'Тег', 'Тег 2', 'Тег 3']);
    const gaps = await sliceRows();
    checkColumns(gaps);
    expect(gaps.some(row => row[1] !== '' && Math.abs(Number(row[1]) - 44) < 1e-8 && row[2] === '404')).toBe(true);
    await setGaps(false);
    const without = await sliceRows();
    await info.attach('Незарегистрированные значения', { body: JSON.stringify({ enabled: gaps, disabled: without }), contentType: 'application/json' });
    checkColumns(without);
    await setGaps(true);
    const restored = await sliceRows();
    checkColumns(restored);
    expect(restored.some(row => row[1] !== '' && Math.abs(Number(row[1]) - 44) < 1e-8 && row[2] === '404')).toBe(true);
    expect(restored).toEqual(expect.arrayContaining(gaps.slice(-2)));
    evidence.push({ gaps, without, restored });
  });
  await info.attach('Строки вкладок', { body: JSON.stringify(evidence), contentType: 'application/json' });
  await test.step('Галка не меняет срезы на фиксированном интервале с разрывом', async () => {
    for (const tag of report.tags.slice(1)) {
      await openReports(page);
      const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/edit_report_tags/${report.id}/` && r.ok());
      await page.locator(`#table_option tr[rec_id="${report.id}"] td.tag2`).click();
      await (await loaded).finished();
      const removed = page.waitForResponse(r => new URL(r.url()).pathname === `/delete_report_tag/${tag.rowId}/`);
      await page.locator(`#table_option tr[rec_id="${tag.rowId}"] td.delete`).click();
      const confirm = page.locator('#my_confirm:visible');
      if (await confirm.isVisible()) await confirm.locator('#btn_ok_confirm').click();
      expect((await (await removed).json()).error).toBeFalsy();
    }
    await configureReport(page, report, { default_type_value: '1', default_type_sort: '1' });
    const epochStart = Date.now() - 1000;
    const write = async (value: number) => {
      await writeReportValue(page, 'Тег', value);
      let data: string[][] = [];
      await expect.poll(async () => {
        await showReport(page, report);
        data = await rows(page, report, 0);
        return data.some(row => row[1] === `${value}м`);
      }, { timeout: 15_000 }).toBe(true);
      return data.find(row => row[1] === `${value}м`)!;
    };
    const before = await write(55);
    await openDeviceTree(page);
    await openDeviceTags(page, 'Устройство');
    const live = page.locator(`#table_option tr[rec_id="${report.tags[0].id}"] td[id^="v"]`);
    await expect(live, 'Получено сохранённое значение перед записью Null').toHaveText('55');
    await live.click();
    await page.locator('#form_edit #value_tag').fill('');
    await page.locator('#form_edit #btn_set_form_value_tag').click();
    await expect(page.locator('#form_edit')).toHaveCount(0);
    await expect(live).toHaveText('Null');
    // Удерживаем Null несколько секундных срезов, чтобы проверить разрыв вдали от границ.
    await page.waitForTimeout(5000);
    const after = await write(66);
    const projectId = new URL(page.url()).searchParams.get('project_id');
    let gap: { dt: string; value: string } | undefined;
    let nullTimes: string[] = [];
    await expect.poll(async () => {
      const response = await page.request.post(`/get_archive_tag/${report.tags[0].id}/?project_id=${projectId}`, {
        data: JSON.stringify({ start_dt: epochStart, end_dt: Date.now(), id: report.tags[0].rowId, type_sort: 1 }),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });
      expect(response.ok()).toBe(true);
      const data = await response.json();
      expect(Array.isArray(data.data)).toBe(true);
      const gaps = data.data.filter((point: { dt: string; value: string }) => point.value === 'Null'
        && displayTime(point.dt) > displayTime(before[0]) && displayTime(point.dt) < displayTime(after[0]));
      gap = gaps[0];
      nullTimes = gaps.map((point: { dt: string }) => point.dt);
      return !!gap;
    }, { timeout: 10_000, message: 'Неопределённость подтверждена именно архивом' }).toBe(true);
    const start = Math.floor(displayTime(before[0]) / 1000) * 1000 - 1000;
    const end = Math.ceil(displayTime(after[0]) / 1000) * 1000 + 1000;
    await configureReport(page, report, { default_type_value: '3', default_type_period: '1' });
    const form = await editReport(page, report);
    await form.locator('#default_type_dt').selectOption('2');
    await selectDate(page, form, 'default_start_dt', start);
    await selectDate(page, form, 'default_end_dt', end);
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_report/${report.id}/` && r.request().method() === 'POST');
    await form.locator('#form_ok').click();
    expect((await (await saved).json()).error).toBeFalsy();
    const generate = async (enabled: boolean, archive = false) => {
      const form = await editReport(page, report);
      const input = form.locator('#enable_null_value');
      if (await input.isChecked() !== enabled) await input.locator('..').locator('span').click();
      const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_report/${report.id}/` && r.request().method() === 'POST');
      await form.locator('#form_ok').click();
      const response = await saved;
      expect(JSON.parse(response.request().postData()!).enable_null_value).toBe(Number(enabled));
      expect((await response.json()).error).toBeFalsy();
      const fresh = await editReport(page, report);
      await expect(fresh.locator('#enable_null_value')).toBeChecked({ checked: enabled });
      await expect(fresh.locator('#default_type_value')).toHaveValue(archive ? '1' : '3');
      await expect(fresh.locator('#default_type_dt')).toHaveValue('2');
      await expect(fresh.locator('#default_start_dt')).toHaveValue(dateText(new Date(start)));
      await expect(fresh.locator('#default_end_dt')).toHaveValue(dateText(new Date(end)));
      await fresh.locator('#form_cancel').click();
      await showReport(page, report);
      if (archive) return rows(page, report, 0);
      await expect(page.locator('#data_report #table_report th')).toHaveText(['Дата/время', 'Тег']);
      const data = await page.locator('#data_report #table_report tr').evaluateAll(nodes => nodes.map(node => [...node.querySelectorAll('td')].map(cell => cell.textContent?.trim() || '')).filter(row => row.length));
      await info.attach('Границы срезов отчёта', { body: JSON.stringify({ enabled, start, end, rows: data }), contentType: 'application/json' });
      for (const row of data) {
        expect(row).toHaveLength(2);
        expect(Number.isFinite(displayTime(row[0])), 'Срез содержит корректную отметку времени').toBe(true);
      }
      expect(data.some(row => row[1] !== '' && Math.abs(Number(row[1]) - 55) < 1e-8
        && displayTime(row[0]) < displayTime(gap!.dt)), 'Значение 55 перед подтверждённым разрывом сохранено').toBe(true);
      expect(data.some(row => row[1] !== '' && Math.abs(Number(row[1]) - 66) < 1e-8
        && displayTime(row[0]) > displayTime(after[0]) - 1000), 'Значение 66 после внутреннего разрыва сохранено').toBe(true);
      return data;
    };
    const insideGap = (row: string[]) => displayTime(row[0]) > displayTime(gap!.dt) + 1000 && displayTime(row[0]) < displayTime(after[0]) - 1000;
    const included = await generate(true);
    const includedGap = included.filter(insideGap);
    expect(includedGap.length, 'При включённой галке есть пустые строки внутри архивного разрыва').toBeGreaterThan(0);
    expect(includedGap.every(row => row[1] === '')).toBe(true);
    const excluded = await generate(false);
    await info.attach('Галка и подтверждённый архивный разрыв', { body: JSON.stringify({ before, gap, after, start, end, included, excluded }), contentType: 'application/json' });
    if (JSON.stringify(excluded) !== JSON.stringify(included)) {
      const path = info.outputPath('Различие срезов после переключения галки.png');
      await page.screenshot({ path });
      await info.attach('Различие срезов после переключения галки', { path, contentType: 'image/png' });
    }
    expect(excluded, 'По уточнению разработчика галка действует только на архивные данные, срезы не меняются').toEqual(included);
    await test.step('Галка исключает неопределённые строки из архива', async () => {
      await configureReport(page, report, { default_type_value: '1' });
      const included = await generate(true, true);
      for (const time of nullTimes) expect.soft(included.map(row => row[0]), 'С галкой показана подтверждённая архивом неопределённая точка').toContain(time);
      for (const value of ['55м', '66м']) expect(included.map(row => row[1])).toContain(value);
      const excluded = await generate(false, true);
      await info.attach('Фильтрация архива', { body: JSON.stringify({ nullTimes, included, excluded }), contentType: 'application/json' });
      const restored = await generate(true, true);
      await info.attach('Повторное включение архивных строк', { body: JSON.stringify(restored), contentType: 'application/json' });
      if (nullTimes.some(time => !included.some(row => row[0] === time))) {
        const path = info.outputPath('Архив с включённой галкой без Null.png');
        await page.screenshot({ path });
        await info.attach('Архив с включённой галкой', { path, contentType: 'image/png' });
      }
      expect(excluded, 'Без галки исключены только подтверждённые неопределённые точки').toEqual(included.filter(row => !nullTimes.includes(row[0])));
      expect(restored, 'Повторное включение возвращает те же архивные строки').toEqual(included);
    });
  });
});
