import { expect, test } from './helpers/test';
import { configureReport, createReportData, showReport, writeReportValue } from './helpers/report';
import { ensureProject, openProject, projectName, signIn } from './helpers/scada';

function time(text: string) {
  const match = /^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?$/.exec(text);
  expect(match, 'Время строки отчёта').not.toBeNull();
  const [, day, month, year, hour, minute, second] = match!.map(Number);
  const ms = Number(match![7] || 0);
  return Date.UTC(year, month - 1, day, hour, minute, second, ms);
}

test.use({ actionTimeout: 10_000, recoveryKinds: ['device', 'tag', 'report', 'report_tag', 'menu_item'] });

test('Срезы и разность используют архивные значения', { tag: ['@reports', '@rpt05', '@base', '@case-0161'] }, async ({ page, onCleanup }, info) => {
  test.setTimeout(150_000);
  await signIn(page);
  await ensureProject(page, projectName);
  await openProject(page, projectName);
  const report = await createReportData(page, onCleanup, info);
  for (const value of [11, 22, 44]) {
    await writeReportValue(page, 'Тег', value);
    await expect.poll(async () => {
      await showReport(page, report);
      return page.locator('#data_report').getByRole('cell', { name: `${value}м`, exact: true }).count();
    }, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
  }
  const data = async () => page.locator('#data_report table tr:not([id])').evaluateAll(rows => rows.map(row =>
    [...row.querySelectorAll('td')].map(cell => cell.textContent?.trim() || '')).filter(row => row.length > 0));
  const archive = await data();
  for (const row of archive) expect(row).toHaveLength(2);
  await configureReport(page, report, { default_type_value: '3', default_type_period: '1' });
  await showReport(page, report);
  const slices = await data();
  await info.attach('Срезы', { body: JSON.stringify({ archive, slices }), contentType: 'application/json' });
  for (const value of [11, 22, 44]) expect(slices.some(row => row[1] !== '' && Math.abs(Number(row[1]) - value) < 1e-8)).toBe(true);
  for (let index = 0; index < slices.length; index++) {
    const row = slices[index];
    expect(row).toHaveLength(2);
    const previous = archive.filter(point => time(point[0]) < time(row[0]) + 1000).at(-1);
    if (previous) {
      expect(row[1]).not.toBe('');
      expect(Number(row[1])).toBeCloseTo(Number(previous[1].slice(0, -1)), 8);
    }
    else expect(row[1]).toBe('');
    if (index) expect(time(row[0]) - time(slices[index - 1][0])).toBe(1000);
  }
  await configureReport(page, report, { default_type_value: '2', default_type_period: '1' });
  await showReport(page, report);
  const differences = await data();
  await info.attach('Разность', { body: JSON.stringify(differences), contentType: 'application/json' });
  const values = differences.filter(row => row.at(-1) !== '').map(row => Number(row.at(-1)));
  expect(values.some(value => Math.abs(value - 11) < 1e-8), 'Разность между11 и22').toBe(true);
  expect(values.some(value => Math.abs(value - 22) < 1e-8), 'Разность между22 и44').toBe(true);
  expect(values.every(value => [0, 11, 22].some(expected => Math.abs(value - expected) < 1e-8)), 'Нет абсолютных44 вместо разности').toBe(true);
  for (const row of differences) {
    expect(row).toHaveLength(2);
    const start = time(row[0]);
    const before = archive.filter(point => time(point[0]) < start).at(-1);
    const after = archive.filter(point => time(point[0]) < start + 1000).at(-1);
    if (!before || !after) continue;
    expect(row.at(-1), 'Зарегистрированный интервал содержит число').not.toBe('');
    expect(Number(row.at(-1)), `Разность для ${row[0]}`).toBeCloseTo(Number(after[1].slice(0, -1)) - Number(before[1].slice(0, -1)), 8);
  }
});
