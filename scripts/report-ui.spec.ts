import { expect, test, type Browser, type Page, type Route, type WebSocketRoute } from '@playwright/test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import type { Server } from 'node:http';

let root: string;
let server: Server;
let url: string;
const oldId = '20261114T000000000Z-00000001';
const latestId = '20261114T000000000Z-00000002';

async function mockBootstrap(page: Page, catalogs: Record<string, unknown>) {
  await page.route('**/api/bootstrap', async route => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ json: { ...data, catalogs } });
  });
}

async function recordTrace(browser: Browser, path: string) {
  const recording = await browser.newContext();
  try {
    await recording.tracing.startChunk({ title: 'Проверка диагностики' });
    const recorded = await recording.newPage();
    await recorded.setContent('<h1>Проверка диагностики</h1>');
    await recording.tracing.stopChunk({ path });
    // Playwright owns the final chunk when closing this context.
    await recording.tracing.startChunk();
  } finally { await recording.close(); }
}

test.beforeAll(async () => {
  mkdirSync('reports', { recursive: true });
  root = mkdtempSync(resolve('reports/report-ui-data-'));
  for (const [index, id] of [oldId, latestId].entries()) {
    const dir = join(root, 'runs', id);
    mkdirSync(join(dir, 'html', 'extra'), { recursive: true });
    writeFileSync(join(dir, 'run.json'), JSON.stringify({
      managedBy: 'scada-playwright-html-v1', id, started: Date.now() - (2 - index) * 1000,
      status: index === 0 ? 'failed' : 'passed', kind: 'selection', total: 1,
      revision: index === 0 ? 'a1b2c3d' : 'e4f5a6b',
      name: index === 0 ? 'Настройки' : 'Руководство',
      sections: [index === 0 ? 'Настройки' : 'Справка'],
      selection: [index === 0 ? 'Сохранение шрифта' : 'Открытие руководства'],
    }));
    writeFileSync(join(dir, 'html', 'index.html'), '<h1>Проверка сохранённого отчёта</h1>');
    writeFileSync(join(dir, 'html', 'extra', 'заметка.txt'), 'Сохранённый файл');
  }
  const { createReportServer } = await import(pathToFileURL(resolve('scripts/report-server.mjs')).href);
  const startedServer = createReportServer({ root });
  await startedServer.ready;
  server = startedServer;
  await new Promise<void>(accept => server.listen(0, '127.0.0.1', accept));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Report server did not start');
  url = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  if (server) await new Promise<void>(accept => server.close(() => accept()));
  if (root) {
    const path = relative(resolve('reports'), resolve(root));
    if (!path || path.startsWith('..') || isAbsolute(path)) throw new Error('Unexpected report fixture path');
    rmSync(root, { recursive: true, force: true });
  }
});

test('Run titles and section tags agree in history and execution without duplicate counts', async ({ page }, testInfo) => {
  const single = { id: latestId, started: Date.now(), status: 'passed', kind: 'base', name: 'Полная база', total: 1,
    selection: ['Сохранение шрифта'], sections: ['Настройки'], bytes: 1024, downloads: [],
    tests: [{ id: 'one', title: 'Сохранение шрифта', status: 'passed', attachments: [] }] };
  const multiple = { ...single, id: oldId, total: 2, selection: ['Сохранение шрифта', 'Запись значения'], sections: ['Настройки', 'Теги'],
    tests: [...single.tests, { id: 'two', title: 'Запись значения', status: 'passed', attachments: [] }] };
  let runs = [single, multiple];
  await page.routeWebSocket('**/api/updates*', () => {});
  await page.route('**/api/bootstrap', async route => {
    const data = await (await route.fetch()).json();
    await route.fulfill({ json: { ...data, state: { ...data.state, runs }, runner: { status: 'idle' } } });
  });
  await page.goto(`${url}/#reports`);
  const one = page.locator(`.run[data-id="${latestId}"]`);
  const many = page.locator(`.run[data-id="${oldId}"]`);
  await expect(one.locator('.run-title')).toHaveText('Сохранение шрифта');
  await expect(many.locator('.run-title')).toHaveText('Выборочные проверки');
  await expect(one.locator('.run-section')).toHaveText(['Настройки']);
  await expect(many.locator('.run-section')).toHaveText(['Настройки', 'Теги']);
  const titleBox = (await one.locator('.run-title').boundingBox())!;
  const tagBox = (await one.locator('.run-section').boundingBox())!;
  expect(Math.abs(tagBox.x - titleBox.x)).toBeLessThan(3);
  expect(tagBox.y).toBeGreaterThan(titleBox.y + titleBox.height);
  const colors = await many.locator('.run-section').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).backgroundColor));
  expect(new Set(colors).size).toBe(2);
  await page.evaluate(() => document.documentElement.classList.add('dark-mode'));
  const darkColors = await many.locator('.run-section').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).backgroundColor));
  expect(darkColors).not.toEqual(colors);
  await page.screenshot({ path: testInfo.outputPath('run-sections-dark.png'), fullPage: true });
  await page.evaluate(() => document.documentElement.classList.remove('dark-mode'));
  await expect(one.locator('.run-meta').getByText('Тестов: 1', { exact: true })).toHaveCount(1);
  await expect(many.locator('.run-meta').getByText('Тестов: 2', { exact: true })).toHaveCount(1);
  await expect(page.getByText('Полная база', { exact: true })).toHaveCount(0);
  await page.getByRole('searchbox').fill('Теги');
  await expect(page.locator('.run')).toHaveCount(1);
  await expect(many).toBeVisible();
  await page.getByRole('searchbox').clear();
  await page.screenshot({ path: testInfo.outputPath('run-sections.png'), fullPage: true });
  await page.getByRole('link', { name: 'Выполнение тестов', exact: true }).click();
  await expect(page.locator('#execution-title')).toHaveText('Сохранение шрифта');
  await expect(page.locator('#execution-sections .run-section')).toHaveText(['Настройки']);
  await expect(page.locator('#execution-sections .run-section')).toHaveCSS('background-color', colors[0]);
  await expect(page.locator('#execution-completed')).toHaveText('1 из 1');
  await page.reload();
  await expect(page.locator('#execution-title')).toHaveText('Сохранение шрифта');
  runs = [multiple, single];
  await page.reload();
  await expect(page.locator('#execution-title')).toHaveText('Выборочные проверки');
  await expect(page.locator('#execution-sections .run-section')).toHaveText(['Настройки', 'Теги']);
  await expect(page.locator('#execution-completed')).toHaveText('2 из 2');
  await page.setViewportSize({ width: 360, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('link', { name: 'Отчёты', exact: true }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('run-sections-mobile.png'), fullPage: true });
});

test.describe('Report dates', () => {
  test.use({ timezoneId: 'Europe/Moscow' });

  test('Reports are grouped by local date and keep matching dates after filtering', async ({ page }, info) => {
    const runs = [
      { id: latestId, started: Date.parse('2026-12-16T21:01:00Z'), status: 'passed' },
      { id: '20261216T000000000Z-00000003', started: Date.parse('2026-12-16T21:00:00Z'), status: 'passed' },
      { id: oldId, started: Date.parse('2026-12-16T20:59:00Z'), status: 'failed' },
    ].map(run => ({ ...run, total: 1, bytes: 0, downloads: [] }));
    await page.routeWebSocket('**/api/updates*', () => {});
    await page.route('**/api/bootstrap', async route => {
      const data = await (await route.fetch()).json();
      await route.fulfill({ json: { ...data, state: { ...data.state, runs } } });
    });
    await page.goto(`${url}/#reports`);
    await expect(page.locator('.run-date')).toHaveText(['17 декабря 2026', '16 декабря 2026']);
    await expect(page.locator('.run-day').first().locator('.run')).toHaveCount(2);
    await expect(page.locator('.run-day').first().locator('.run').first()).toHaveAttribute('data-id', latestId);
    await expect(page.locator('.run-day').last().locator('.run')).toHaveAttribute('data-id', oldId);
    await page.locator(`.run[data-id="${latestId}"] summary`).click();
    await page.getByRole('searchbox').fill('17.12.2026');
    await expect(page.locator('.run-date')).toHaveText(['17 декабря 2026']);
    await expect(page.locator(`.run[data-id="${latestId}"] details`)).toHaveAttribute('open', '');
    await page.getByRole('searchbox').clear();
    await page.getByRole('button', { name: /^С ошибками/ }).click();
    await expect(page.locator('.run-date')).toHaveText(['16 декабря 2026']);
    await page.getByRole('searchbox').fill('нет совпадений');
    await expect(page.locator('.run-day')).toHaveCount(0);
    await expect(page.getByText('Прогоны не найдены', { exact: true })).toBeVisible();
    await page.getByRole('searchbox').clear();
    await page.locator('#filters').getByRole('button', { name: /^Все/ }).click();
    const dateFrom = page.getByLabel('Дата запуска от', { exact: true });
    const dateTo = page.getByLabel('Дата запуска до', { exact: true });
    await dateFrom.fill('2026-12-17');
    await expect(page.locator('.run')).toHaveCount(2);
    await expect(page.locator('.run-date')).toHaveText(['17 декабря 2026']);
    await page.getByRole('button', { name: /^С ошибками/ }).click();
    await expect(page.locator('.run')).toHaveCount(0);
    await dateFrom.clear();
    await expect(page.locator('.run-date')).toHaveText(['16 декабря 2026']);
    await page.locator('#filters').getByRole('button', { name: /^Все/ }).click();
    await dateTo.fill('2026-12-16');
    await expect(page.locator('.run')).toHaveCount(1);
    await expect(page.locator('.run-date')).toHaveText(['16 декабря 2026']);
    await dateFrom.fill('2026-12-16');
    await expect(page.locator('.run')).toHaveCount(1);
    await dateTo.fill('2026-12-17');
    await expect(page.locator('.run')).toHaveCount(3);
    await page.getByRole('searchbox').fill('17.12.2026');
    await expect(page.locator('.run')).toHaveCount(2);
    await page.getByRole('button', { name: /^С ошибками/ }).click();
    await expect(page.locator('.run')).toHaveCount(0);
    await page.getByRole('searchbox').clear();
    await expect(page.locator('.run')).toHaveCount(1);
    await page.locator('#filters').getByRole('button', { name: /^Все/ }).click();
    await dateFrom.fill('2026-12-17');
    await dateTo.fill('2026-12-16');
    await expect(page.locator('.run')).toHaveCount(0);
    await expect(dateFrom).toHaveValue('2026-12-17');
    await expect(dateTo).toHaveValue('2026-12-16');
    await dateTo.clear();
    await dateFrom.fill('2030-01-01');
    await expect(page.locator('.run')).toHaveCount(0);
    await expect(dateFrom).toHaveValue('2030-01-01');
    await dateFrom.clear();
    await dateTo.fill('2020-01-01');
    await expect(page.locator('.run')).toHaveCount(0);
    await expect(dateTo).toHaveValue('2020-01-01');
    await dateTo.clear();
    await expect(page.locator('.run')).toHaveCount(3);
    await page.screenshot({ path: info.outputPath('report-dates.png'), fullPage: true });
    await page.setViewportSize({ width: 360, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await dateFrom.fill('2026-12-16');
    await dateTo.fill('2026-12-17');
    await expect(page.locator('.run')).toHaveCount(3);
    await page.screenshot({ path: info.outputPath('report-date-range-mobile.png'), fullPage: true });
  });
});

test('Report cards keep tags, diagnostics and download choices isolated and aligned', async ({ page }, info) => {
  const sections = ['Проекты', 'Аварии', 'Пользователи', 'Теги', 'Формулы', 'Карты', 'Отчёты', 'Настройки'];
  const runs = [
    { id: latestId, status: 'failed', started: Date.now(), total: 8, revision: 'ac57534', sections,
      bytes: 1024, downloads: [{ name: 'заметка.txt', bytes: 10, url: `/runs/${latestId}/html/extra/заметка.txt` }],
      reportUrl: `/runs/${latestId}/html/index.html`, reportArchiveUrl: `/runs/${latestId}/report.zip`, failedTraceArchiveUrl: `/runs/${latestId}/failed-traces.zip` },
    { id: oldId, status: 'interrupted', started: Date.now() - 1000, total: 2, bytes: 1024, downloads: [], sections: ['Формулы', 'Карты'],
      failedTraceArchiveUrl: `/runs/${oldId}/failed-traces.zip`,
      tests: [
        { id: 'failed', title: 'Ошибка в формуле и её исправление', status: 'failed', attachments: [{ name: 'trace', path: 'results/formula/trace.zip' }] },
        { id: 'stopped', title: 'Прямое чтение карты и объектов требует доступа', status: 'interrupted', attachments: [] },
      ], artifacts: [{ name: 'formula/trace.zip', bytes: 100, url: `/runs/${oldId}/artifacts/formula/trace.zip`, traceUrl: '/trace/index.html?trace=sample' }] },
    { id: '20261217T000000000Z-00000003', status: 'passed', started: Date.now() - 2000, total: 1, bytes: 1024, downloads: [], sections: ['Теги'],
      failedTraceArchiveUrl: `/runs/${latestId}/failed-traces.zip`,
      selection: ['Запись значения'], reportUrl: `/runs/${latestId}/html/index.html`, reportArchiveUrl: `/runs/${latestId}/report.zip` },
  ];
  let revision = 100;
  await page.routeWebSocket('**/api/updates*', () => {});
  await page.route(/\/api\/(bootstrap|state)$/, async route => {
    const data = await (await route.fetch()).json();
    const state = { ...(data.state || data), revision: revision++, runs };
    await route.fulfill({ json: route.request().url().endsWith('/bootstrap') ? { ...data, state } : state });
  });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${url}/#reports`);
  const first = page.locator(`.run[data-id="${latestId}"]`);
  const interrupted = page.locator(`.run[data-id="${oldId}"]`);
  const successful = page.locator('.run').last();
  await expect(first.locator('.run-section:visible')).toHaveCount(3);
  const toggle = first.getByRole('button', { name: 'Ещё 5', exact: true });
  await toggle.click();
  await expect(first.locator('.run-section:visible')).toHaveCount(8);
  await page.locator('#refresh').click();
  await expect(first.getByRole('button', { name: 'Свернуть', exact: true })).toHaveAttribute('aria-expanded', 'true');
  await first.getByRole('button', { name: 'Свернуть', exact: true }).click();
  await expect(first.locator('.run-section:visible')).toHaveCount(3);
  await expect(page).toHaveURL(`${url}/#reports`);
  await first.locator('summary').click();
  await expect(first.getByText('Сохранённые файлы', { exact: true })).toHaveCount(0);
  await expect(first.locator('.saved-files, .run-diagnostics')).toHaveCount(0);
  await expect(first.locator('.run-properties')).toContainText('Версия ac57534');
  await interrupted.locator('.run-title').click();
  await expect(interrupted.locator('.diagnostic-test-name')).toHaveText(['Ошибка в формуле и её исправление', 'Прямое чтение карты и объектов требует доступа']);
  await expect(interrupted.getByRole('button', { name: 'Открыть', exact: true })).toBeDisabled();
  await expect(interrupted.locator('.diagnostic-test-actions').getByRole('button', { name: 'Скачать', exact: true })).toBeDisabled();
  await expect(interrupted.getByText('Файлы запуска', { exact: true })).toHaveCount(0);
  await expect(interrupted.getByRole('link', { name: 'Открыть', exact: true })).toHaveAttribute('href', '/trace/index.html?trace=sample');
  await expect(interrupted.locator('.run-actions').getByRole('link', { name: 'Скачать', exact: true })).toBeVisible();
  await expect(successful.getByRole('button', { name: /Скачать/ })).toHaveCount(0);
  const downloading = page.waitForEvent('download');
  await successful.getByRole('link', { name: 'Скачать', exact: true }).click();
  expect(await (await downloading).failure()).toBeNull();
  const actionGaps = await page.locator('.diagnostic-test').evaluateAll(rows => rows.map(row => row.querySelector('.diagnostic-test-actions')!.getBoundingClientRect().x - row.querySelector('.diagnostic-test-status')!.getBoundingClientRect().right));
  for (const gap of actionGaps) expect(gap).toBeCloseTo(16, 0);
  const actionPositions = await page.locator('.run-actions').evaluateAll(rows => rows.map(row => ['.run-download', '.run-pin', '.run-delete'].map(selector => row.querySelector(selector)!.getBoundingClientRect().x)));
  expect(actionPositions[0]).toEqual(actionPositions[1]);
  expect(actionPositions[1]).toEqual(actionPositions[2]);
  const title = await first.locator('.run-title').boundingBox();
  const meta = await first.locator('.run-meta').boundingBox();
  const tags = await first.locator('.run-card-sections').boundingBox();
  expect(meta!.y).toBeGreaterThanOrEqual(title!.y + title!.height);
  expect(tags!.y).toBeGreaterThanOrEqual(meta!.y + meta!.height);
  const open = first.getByRole('button', { name: 'Скачать отчёт', exact: true });
  await open.click();
  const menu = page.getByRole('menu', { name: 'Скачать отчёт', exact: true });
  await expect(menu.getByRole('menuitem')).toHaveCount(2);
  await menu.getByRole('menuitem').first().hover();
  await expect(menu.getByRole('menuitem').first()).toHaveCSS('text-decoration-line', 'none');
  const onTop = await menu.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    const blocker = document.createElement('button');
    blocker.style.cssText = `position:fixed;left:${bounds.left}px;top:${bounds.top}px;width:${bounds.width}px;height:${bounds.height}px;z-index:2147483647`;
    document.body.append(blocker);
    const result = !!document.elementFromPoint(bounds.left + 20, bounds.top + 20)?.closest('#report-download');
    blocker.remove();
    return result;
  });
  expect(onTop).toBe(true);
  await page.keyboard.press('Escape');
  await expect(menu).not.toBeVisible();
  await expect(open).toBeFocused();
  await open.press('ArrowDown');
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem').last()).toBeFocused();
  await page.keyboard.press('Escape');
  await open.click();
  await page.mouse.click(5, 5);
  await expect(menu).not.toBeVisible();
  for (const theme of ['dark-mode', 'light-mode']) {
    await page.evaluate(theme => { document.documentElement.classList.toggle('dark-mode', theme === 'dark-mode'); }, theme);
    await page.screenshot({ path: info.outputPath(`report-cards-${theme}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 360, height: 900 });
  await open.click();
  await expect(menu).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press('Escape');
  expect(errors).toEqual([]);
});

test('Navigation keeps local state and opens documentation with native modified clicks', async ({ page }) => {
  await page.goto(url);
  const navigation = page.getByRole('navigation', { name: 'Разделы', exact: true });
  await navigation.locator('[data-view="launch"]').click();
  await expect(navigation.locator('a')).toHaveText(['Запуск', /\d|^$/, 'Отчёты', 'Диагностика', 'Документация']);
  await page.locator('#launch-role').selectOption('admin');
  await page.locator('#launch-headed').uncheck();
  const selected = page.locator('#case-options .case-row input[type="checkbox"]').first();
  await selected.check();
  await page.locator('#launch-workers').fill('2');
  await page.evaluate(() => { document.body.dataset.navigationMarker = 'same-document'; });
  for (const section of ['launch', 'documentation', 'reports']) {
    await expect(navigation.locator(`[data-view="${section}"]`)).toHaveAttribute('href', `#${section}`);
  }
  for (const source of ['launch', 'reports']) {
    await navigation.locator(`[data-view="${source}"]`).click();
    for (const options of [{ button: 'middle' as const }, { modifiers: ['Control'] as 'Control'[] }]) {
      const opened = page.context().waitForEvent('page');
      await navigation.locator('[data-view="documentation"]').click(options);
      const documentation = await opened;
      try {
        await expect(documentation).toHaveURL(`${url}/#documentation`);
        await expect(documentation.locator('#documentation-view')).toBeVisible();
        await expect(documentation.locator('[data-view="documentation"]')).toHaveAttribute('aria-current', 'page');
        await expect(page).toHaveURL(`${url}/#${source}`);
      } finally { await documentation.close(); }
    }
  }
  await navigation.locator('[data-view="documentation"]').click();
  await expect(page.locator('#documentation-view')).toBeVisible();
  await navigation.locator('[data-view="launch"]').click();
  await expect(selected).toBeChecked();
  await expect(page.locator('#launch-workers')).toHaveValue('2');
  await expect(page.locator('body')).toHaveAttribute('data-navigation-marker', 'same-document');
  await page.goBack();
  await expect(page).toHaveURL(`${url}/#documentation`);
  await expect(page.locator('#documentation-view')).toBeVisible();
  await page.goForward();
  await expect(page.locator('#launch-view')).toBeVisible();
  await page.locator('#launch-execution-tab').click();
  await expect(page).toHaveURL(`${url}/#launch/execution`);
  await page.goBack();
  await expect(page.locator('#launch-form')).toBeVisible();
  await page.goForward();
  await expect(page.locator('#execution-view')).toBeVisible();
  await page.locator('#launch-selection-tab').click();
  await page.reload();
  await expect(page.locator('#case-options')).toBeEnabled();
  await expect(page.locator('#selected-count')).toContainText('Выбрано 1');
  await expect(selected).toBeChecked();
  await expect(page.locator('#launch-workers')).toHaveValue('2');
  await expect(page.locator('#launch-start')).toBeEnabled();
  await expect(page.locator('#launch-role')).toHaveValue('admin');
  await expect(page.locator('#launch-headed')).not.toBeChecked();
  await selected.uncheck();
  await expect(page.locator('#launch-start')).toBeDisabled();
  await page.reload();
  await expect(page.locator('#selected-count')).toContainText('Выбрано 0');
  await page.evaluate(() => sessionStorage.setItem('launch-options', '{broken'));
  await page.reload();
  await expect(page.locator('#case-options')).toBeEnabled();
  await expect(page.locator('#launch-role')).toHaveValue('user');
  await expect(page.locator('#launch-workers')).toHaveValue('1');
});

test('A pending catalog leaves reports available and enables launching only after fresh documentation arrives', async ({ page }) => {
  const catalogs = Object.fromEntries(await Promise.all(['user', 'admin'].map(async role => [role,
    await (await page.request.get(`${url}/api/catalog?role=${role}`)).json()])));
  const errors: string[] = [];
  let connection: WebSocketRoute | undefined;
  let catalogRequests = 0;
  page.on('pageerror', error => errors.push(error.message));
  await page.routeWebSocket('**/api/updates*', socket => { connection = socket; });
  let startupError = '';
  let startupCatalogs = {};
  await page.route('**/api/bootstrap', async route => {
    const data = await (await route.fetch()).json();
    await route.fulfill({ json: { ...data, catalogs: startupCatalogs, catalogError: startupError } });
  });
  await page.route('**/api/catalog?*', route => { catalogRequests++; return route.abort(); });
  await page.addInitScript(id => sessionStorage.setItem('launch-options', JSON.stringify({ ids: [id] })), catalogs.user.cases[0].id);
  await page.goto(url);
  await expect(page.locator('#runs .run')).toHaveCount(2);
  await page.getByRole('link', { name: 'Запуск', exact: true }).click();
  await expect(page.locator('#case-list')).toHaveText('Загрузка каталога…');
  await expect(page.locator('#launch-start')).toBeDisabled();
  await page.locator('#launch-role').selectOption('admin');
  await page.getByRole('link', { name: 'Документация', exact: true }).click();
  await expect(page.locator('#documentation')).toHaveText('Загрузка каталога…');
  await page.getByRole('link', { name: 'Отчёты', exact: true }).click();
  await expect(page.locator('#runs .run')).toHaveCount(2);
  expect(catalogRequests).toBe(0);
  await expect.poll(() => !!connection).toBe(true);
  connection!.send(JSON.stringify({ type: 'documentation-error', data: { message: 'Каталог временно недоступен.' } }));
  await page.getByRole('link', { name: 'Запуск', exact: true }).click();
  await expect(page.locator('#case-list')).toHaveText('Каталог временно недоступен.');
  await expect(page.locator('#launch-start')).toBeDisabled();
  await expect(page.locator('#launch-catalog-refresh')).toBeEnabled();
  connection!.send(JSON.stringify({ type: 'documentation', data: { catalogs } }));
  await expect(page.locator('#case-list .case-row')).toHaveCount(catalogs.admin.cases.length);
  await expect(page.locator('#launch-start')).toBeEnabled();
  await expect(page.locator('#launch-command')).toContainText('--project admin');
  await page.getByRole('link', { name: 'Документация', exact: true }).click();
  await expect(page.locator('.documentation-case')).toHaveCount(catalogs.admin.cases.length);
  startupCatalogs = catalogs;
  startupError = 'Не удалось проверить актуальность каталога.';
  await page.goto(`${url}/#launch`);
  connection = undefined;
  await page.reload();
  await expect(page.locator('#case-list')).toHaveText(startupError);
  await expect(page.locator('#launch-start')).toBeDisabled();
  await expect.poll(() => !!connection).toBe(true);
  connection!.send(JSON.stringify({ type: 'documentation', data: { catalogs } }));
  await expect(page.locator('#launch-start')).toBeEnabled();
  expect(catalogRequests).toBe(0);
  expect(errors).toEqual([]);
});

test('Execution has its own screen, preserves selection and restores live results after reload', async ({ page }) => {
  const id = '20261124T210000000Z-00000009';
  let current: Record<string, unknown> | undefined;
  let runner: Record<string, unknown> = { status: 'idle', output: '', revision: 0 };
  let connection: WebSocketRoute;
  let history: Record<string, unknown>;
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.routeWebSocket('**/api/updates*', socket => { connection = socket; });
  await page.route('**/api/bootstrap', async route => {
    const data = await (await route.fetch()).json();
    history = { ...data.state, revision: 1, runs: current ? [current] : [] };
    await route.fulfill({ json: { ...data, state: history, runner } });
  });
  await page.route('**/api/run', async route => {
    current = { id, status: 'running', name: 'Вход и сеанс', started: Date.now(), total: 2, downloads: [], tests: [
      { id: 'one', title: 'Выход из системы', status: 'passed', duration: 1200, attachments: [] },
      { id: 'two', title: 'Открытие страницы входа', status: 'running', attachments: [] },
    ] };
    runner = { status: 'running', runId: id, started: current.started, count: 2, revision: 1, output: 'Running 2 tests' };
    history = { ...history, revision: 2, runs: [current] };
    connection.send(JSON.stringify({ type: 'state', data: history }));
    await route.fulfill({ json: runner });
  });
  await page.goto(`${url}/#launch`);
  await expect(page.getByRole('tab', { name: 'Выбор тестов', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('checkbox', { name: 'Выход из системы', exact: true }).check();
  await page.getByRole('checkbox', { name: 'Открытие страницы входа', exact: true }).check();
  await page.locator('#case-search').fill('страницы');
  await page.getByRole('spinbutton', { name: 'workers', exact: true }).fill('2');
  await page.getByRole('button', { name: 'Запустить', exact: true }).click();
  await expect(page).toHaveURL(`${url}/#launch/execution`);
  await expect(page.locator('#launch-form')).toBeHidden();
  await expect(page.locator('#execution-view')).toBeVisible();
  await expect(page.locator('#launch-start')).toBeVisible();
  await expect(page.locator('#execution-progress')).toHaveAttribute('value', '1');
  await expect(page.locator('#execution-progress')).toHaveAttribute('max', '2');
  await expect(page.locator('#execution-tests .test-status')).toHaveText(['Пройден', 'Выполняется']);
  await expect(page.locator('#execution-log')).not.toHaveAttribute('open', '');
  await page.locator('#execution-log summary').click();
  await expect(page.locator('#runner-output')).toContainText('Running 2 tests');
  await page.getByRole('tab', { name: 'Выбор тестов', exact: true }).click();
  await expect(page.locator('#case-search')).toHaveValue('страницы');
  await expect(page.locator('#selected-count')).toContainText('Выбрано 2');
  await expect(page.locator('#launch-workers')).toHaveValue('2');
  await expect(page.locator('#launch-start')).toBeDisabled();
  await page.getByRole('tab', { name: /^Выполнение/ }).click();
  await page.getByRole('link', { name: 'Документация', exact: true }).click();
  await expect(page.locator('#launch-status')).toContainText('1/2');
  await expect(page.locator('#launch-status')).toBeVisible();
  await page.getByRole('link', { name: 'Выполнение тестов', exact: true }).click();
  await expect(page.locator('#execution-view')).toBeVisible();
  await page.getByRole('link', { name: 'Запуск', exact: true }).click();
  await expect(page.locator('#launch-form')).toBeVisible();
  await expect(page).toHaveURL(url + '/#launch');
  await page.getByRole('link', { name: 'Выполнение тестов', exact: true }).click();
  await expect(page.locator('#execution-view')).toBeVisible();
  await expect(page).toHaveURL(url + '/#launch/execution');
  await page.reload();
  await expect(page.locator('#execution-tests .test-status')).toHaveText(['Пройден', 'Выполняется']);
  await page.getByRole('tab', { name: 'Выбор тестов', exact: true }).click();
  await expect(page.locator('#case-search')).toHaveValue('страницы');
  await expect(page.locator('#selected-count')).toContainText('Выбрано 2');
  await expect(page.locator('#launch-workers')).toHaveValue('2');
  await page.getByRole('tab', { name: /^Выполнение/ }).click();
  const finished = { ...current, status: 'failed', ended: Date.now(), reportUrl: `/runs/${id}/html/index.html`, tests: [
    { id: 'one', title: 'Выход из системы', status: 'passed', duration: 1200, attachments: [] },
    { id: 'two', title: 'Открытие страницы входа', status: 'failed', duration: 5000, errors: ['Ожидалась форма <входа>'], attachments: [] },
  ] };
  connection!.send(JSON.stringify({ type: 'state', data: { ...history!, revision: 3, runs: [finished] } }));
  connection!.send(JSON.stringify({ type: 'runner', data: { ...runner, status: 'failed', revision: 2, ended: finished.ended } }));
  await expect(page.locator('#execution-progress')).toHaveAttribute('value', '2');
  await expect(page.locator('#execution-failed')).toHaveText('1');
  await expect(page.locator('#runner-report')).toBeVisible();
  await expect(page.locator('#runner-report')).toHaveAttribute('href', `/runs/${id}/html/index.html`);
  await expect(page.locator('#launch-start')).toBeEnabled();
  await expect(page.locator('#execution-tests details, #execution-tests summary')).toHaveCount(0);
  await expect(page.locator('#execution-tests [role="listitem"]').last()).toHaveText('ОшибкаОткрытие страницы входа5.0 с');
  for (const theme of ['light-mode', 'dark-mode']) {
    await page.evaluate(theme => document.documentElement.className = theme, theme);
    await page.setViewportSize({ width: 360, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.getByRole('tab', { name: /^Выполнение/ }).focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('tab', { name: 'Выбор тестов', exact: true })).toBeFocused();
  await expect(page.locator('#launch-form')).toBeVisible();
  await page.getByRole('checkbox', { name: 'Открытие страницы входа', exact: true }).check();
  await page.route('**/api/run', route => route.fulfill({ status: 409, json: { error: 'Каталог изменился.' } }));
  await page.getByRole('tab', { name: /^Выполнение/ }).click();
  await page.getByRole('button', { name: 'Запустить', exact: true }).click();
  await expect(page.locator('#runner-status')).toHaveText('Ошибка запуска');
  await page.locator('#execution-log summary').click();
  await expect(page.locator('#runner-output')).toHaveText('Каталог изменился.');
  expect(errors).toEqual([]);
});

test('Stop waits for cleanup, survives reload and unlocks launching after interruption', async ({ page }) => {
  const id = '20261125T000000000Z-00000030';
  let runner = { status: 'running', runId: id, count: 1, started: Date.now(), revision: 1 };
  let history: Record<string, unknown>;
  let connection: WebSocketRoute;
  let connections = 0;
  let stopRequest!: (route: Route) => void;
  const requested = new Promise<Route>(resolve => { stopRequest = resolve; });
  await page.addInitScript(() => sessionStorage.setItem('launch-options', JSON.stringify({ ids: ['case-0001'] })));
  await page.routeWebSocket('**/api/updates*', socket => { connection = socket; connections++; });
  await page.route('**/api/bootstrap', async route => {
    const data = await (await route.fetch()).json();
    history = { ...data.state, revision: 1, runs: [{ id, status: 'running', total: 1, started: runner.started, bytes: 0, downloads: [] }] };
    await route.fulfill({ json: { ...data, runner, state: history } });
  });
  await page.route('**/api/stop', route => { stopRequest(route); });
  await page.goto(`${url}/#launch/execution`);
  const stop = page.locator('#launch-stop');
  await expect(stop).toBeEnabled();
  await stop.click();
  const request = await requested;
  expect(request.request().postDataJSON()).toEqual({ runId: id });
  await expect(stop).toBeDisabled();
  await expect(stop).toHaveText('Останавливается…');
  await expect(page.locator('#launch-start')).toBeDisabled();
  runner = { ...runner, status: 'stopping', revision: 2 };
  await request.fulfill({ json: runner });
  await expect(page.locator('#runner-status')).toHaveText('Останавливается…');
  await page.reload();
  await expect.poll(() => connections).toBe(2);
  await expect(stop).toHaveText('Останавливается…');
  await expect(stop).toBeDisabled();
  await expect(page.locator('#runner-status')).toHaveText('Останавливается…');
  await expect(page.locator('#launch-start')).toBeDisabled();
  connection!.send(JSON.stringify({ type: 'snapshot', data: {
    runner: { ...runner, status: 'interrupted', revision: 3, ended: Date.now() },
    state: { ...history!, revision: 2, runs: [{ id, status: 'interrupted', total: 1, started: runner.started, tests: [], bytes: 0, downloads: [] }] },
  } }));
  await expect(page.locator('#notice')).toBeEmpty();
  await expect(stop).toBeHidden();
  await expect(page.locator('#runner-status')).toHaveText('Прерван');
  await expect(page.locator('#launch-start')).toBeEnabled();
});

test('Starting a run keeps its total through initial server updates', async ({ page }) => {
  let socket: WebSocketRoute;
  let history: Record<string, unknown>;
  let receive: (route: Route) => void;
  const requested = new Promise<Route>(resolve => { receive = resolve; });
  await page.routeWebSocket('**/api/updates*', route => { socket = route; });
  await page.route('**/api/bootstrap', async route => {
    const data = await (await route.fetch()).json();
    history = data.state;
    await route.fulfill({ json: { ...data, runner: { status: 'idle', revision: 0 } } });
  });
  await page.route('**/api/run', route => { receive(route); });
  await page.goto(`${url}/#launch`);
  await page.getByRole('checkbox', { name: 'Выход из системы', exact: true }).check();
  await page.getByRole('checkbox', { name: 'Открытие страницы входа', exact: true }).check();
  await page.evaluate(() => {
    const badge = document.querySelector('#launch-status')!;
    const samples: string[] = [];
    new MutationObserver(() => {
      samples.push(badge.textContent!.trim());
      document.documentElement.dataset.startupSamples = JSON.stringify(samples);
    }).observe(badge, { childList: true, subtree: true, characterData: true, attributes: true });
  });
  await page.getByRole('button', { name: 'Запустить', exact: true }).click();
  const request = await requested;
  await expect(page.locator('#launch-status')).toHaveText('0/2');
  socket!.send(JSON.stringify({ type: 'runner', data: { status: 'starting', count: 2, revision: 1, output: '' } }));
  await expect(page.locator('#launch-status')).toHaveText('0/2');
  const run = { id: '20261124T220000000Z-0000000a', status: 'running', started: Date.now(), downloads: [] };
  const runner = { status: 'running', count: 2, runId: run.id, revision: 2, started: run.started, output: '' };
  socket!.send(JSON.stringify({ type: 'snapshot', data: { runner, state: { ...history!, revision: 2, runs: [run] } } }));
  await expect(page.locator('#execution-progress')).toHaveAttribute('max', '2');
  await expect(page.locator('#launch-status')).toHaveText('0/2');
  await request.fulfill({ json: runner });
  socket!.send(JSON.stringify({ type: 'state', data: { ...history!, revision: 3, runs: [{ ...run, total: 2, tests: [
    { id: 'one', title: 'Выход из системы', status: 'passed', attachments: [] },
    { id: 'two', title: 'Открытие страницы входа', status: 'running', attachments: [] },
  ] }] } }));
  await expect(page.locator('#launch-status')).toHaveText('1/2');
  const samples = await page.evaluate(() => JSON.parse(document.documentElement.dataset.startupSamples!)) as string[];
  expect(samples.length).toBeGreaterThan(0);
  expect(samples.every(sample => /^(0|1)\/2$/.test(sample))).toBe(true);
  for (const icon of await page.locator('#launch-status .status-icon, .execution-counts .status-icon').all()) {
    await expect(icon).toHaveCSS('width', '16px');
    await expect(icon).toHaveCSS('height', '16px');
    await expect(icon.locator('svg use')).toHaveAttribute('href', /^#(?:passed|failed|running|skipped|interrupted)$/);
  }
  await expect(page.locator('symbol#running')).toHaveCount(1);
});

test('The launcher shares a cached catalog, filters semantic tags and shows role requirements', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  let submitted: unknown;
  let starts = 0;
  let connection: WebSocketRoute | undefined;
  await page.routeWebSocket('**/api/updates*', socket => { connection = socket; });
  let catalogRequests = 0;
  let conditionalRequests = 0;
  const makeCatalog = (role: string) => {
    const version = `v-${role}`;
    const common = { description: 'После выхода доступ к данным закрыт.',
      cleanup: 'Объекты не создаются.', section: 'access', purposes: ['functional'], changesAccess: false,
      conditions: [{ condition: 'Пользователь вошёл в систему.', expected: 'После выхода доступ закрыт.' }],
      preparation: 'Войти в систему.',
      requirements: { permissions: ['project.access'], adminStages: [] },
      project: role, access: { requires: role === 'admin' ? ['administrator'] : ['project.access'], forbids: [], adminStages: [] } };
    return {
      version, role, sections: { access: 'Вход и сеанс', tags: 'Теги' },
      purposes: { functional: 'Функциональные проверки', permissions: 'Проверки прав доступа', validation: 'Проверки ввода данных' },
      permissions: { administrator: 'Администратор', 'project.access': 'Доступ к проекту', 'tag.write': 'Запись значения тега' },
      cases: [
        { ...common, id: 'case-0001', title: 'Выход из системы', file: 'access.spec.ts', location: 'tests/access.spec.ts:4' },
        { ...common, id: 'case-0002', title: 'Отказ во входе', file: 'access.spec.ts', location: 'tests/access.spec.ts:17' },
        { ...common, id: 'case-0058', title: 'Запрет записи без права', file: 'rights.spec.ts', location: 'tests/rights.spec.ts:100',
          project: 'permissions', purposes: ['permissions'], section: 'tags', changesAccess: true,
          conditions: [{ condition: 'У пользователя нет права на запись значения тега.', expected: 'Значение не меняется.' }],
          requirements: { permissions: [], adminStages: ['setup', 'cleanup'] },
          access: { requires: [], forbids: ['tag.write'], adminStages: ['setup', 'cleanup'] } },
      ],
    };
  };
  await mockBootstrap(page, { user: makeCatalog('user'), admin: makeCatalog('admin') });
  await page.route('**/api/catalog?*', async route => {
    catalogRequests++;
    const role = new URL(route.request().url()).searchParams.get('role') || 'user';
    const etag = `"v-${role}"`;
    if (route.request().headers()['if-none-match'] === etag) {
      conditionalRequests++;
      await route.fulfill({ status: 304, headers: { ETag: etag } });
    } else await route.fulfill({ headers: { ETag: etag }, json: makeCatalog(role) });
  });
  await page.route('**/api/run', async route => {
    starts++;
    submitted = route.request().postDataJSON();
    connection!.send(JSON.stringify({ type: 'runner', data: { status: 'passed', count: 1, output: '1 passed', runId: latestId, revision: 2 } }));
    await route.fulfill({ json: { status: 'running', count: 1, runId: latestId, revision: 1 } });
  });
  await page.goto(url);
  await page.getByRole('link', { name: 'Запуск', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Набор', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Запустить', exact: true })).toBeDisabled();
  await expect(page.getByRole('combobox', { name: 'Назначение', exact: true })).toHaveValue('');
  await expect(page.getByRole('checkbox', { name: 'Запрет записи без права' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Право', exact: true }).selectOption('administrator');
  await expect(page.getByRole('checkbox', { name: 'Выход из системы', exact: true })).toBeHidden();
  await expect(page.getByRole('checkbox', { name: 'Запрет записи без права' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Роль', exact: true }).selectOption('admin');
  await expect(page.getByRole('checkbox', { name: 'Запрет записи без права' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Право', exact: true }).selectOption('project.access');
  await expect(page.getByRole('checkbox', { name: 'Запрет записи без права' })).toBeHidden();
  await page.getByRole('checkbox', { name: 'Выход из системы', exact: true }).check();
  await expect(page.locator('#launch-command')).toContainText('--project admin');
  await expect(page.locator('#launch-command')).toContainText('case-0001');
  await page.getByRole('checkbox', { name: 'headed', exact: true }).uncheck();
  await page.getByRole('spinbutton', { name: 'workers', exact: true }).fill('2');
  await expect(page.locator('#launch-command')).not.toContainText('--headed');
  await expect(page.locator('#launch-command')).toContainText('--workers=2');
  await page.getByRole('button', { name: 'Запустить', exact: true }).click();
  expect(submitted).toEqual({ version: 'v-admin', role: 'admin', headed: false, workers: 2, ids: ['case-0001'] });
  await expect(page.locator('#runner-output')).toContainText('1 passed');
  await page.getByRole('link', { name: 'Документация', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Роль', exact: true })).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: 'Назначение', exact: true })).toHaveValue('');
  await expect(page.locator('.documentation-case:visible')).toHaveCount(3);
  const original = await page.locator('.documentation-case').first().elementHandle();
  const beforeFiltering = catalogRequests;
  await page.getByRole('searchbox', { name: 'Поиск в документации' }).fill('Выход из системы');
  await expect(page.locator('.documentation-case:visible')).toHaveCount(1);
  expect(await page.locator('.documentation-case').first().evaluate((node, original) => node === original, original)).toBe(true);
  await page.locator('.documentation-case:visible summary').click();
  await expect(page.getByRole('heading', { name: 'Условия теста', exact: true })).toBeVisible();
  await expect(page.locator('.documentation-case:visible')).toContainText('После выхода доступ закрыт.');
  await expect(page.locator('.documentation-case:visible')).toContainText('Доступ к проекту');
  await expect(page.getByRole('list', { name: 'Необходимый доступ', exact: true }).getByRole('listitem')).toHaveText(['Доступ к проекту']);
  await page.getByRole('combobox', { name: 'Право', exact: true }).selectOption('project.access');
  await expect(page.locator('.documentation-case:visible')).toHaveCount(1);
  await expect(page.getByRole('list', { name: 'Необходимый доступ', exact: true }).getByRole('listitem')).toHaveText(['Доступ к проекту']);
  await expect(page.locator('.documentation-case:visible')).toHaveCount(1);
  expect(catalogRequests).toBe(beforeFiltering);
  await page.getByRole('button', { name: 'Обновить каталог', exact: true }).click();
  await expect.poll(() => conditionalRequests).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Выбрать для запуска', exact: true }).click();
  await expect(page.locator('#launch-view')).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Роль', exact: true })).toHaveValue('admin');
  await expect(page.locator('#launch-command')).toContainText('case-0001');
  await expect(page.locator('#launch-command')).toContainText('--workers=2');
  expect(starts).toBe(1);
  await page.getByRole('link', { name: 'Документация', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Подготовка и запуск', exact: true })).toHaveCount(0);
  const allSections = page.getByRole('button', { name: 'Все разделы', exact: true });
  const section = page.locator('#documentation-nav button:not(:first-child):visible').first();
  await section.click();
  await expect(section).toHaveAttribute('aria-pressed', 'true');
  await expect(section).toHaveCSS('box-shadow', 'none');
  await expect(allSections).toHaveAttribute('aria-pressed', 'false');
  const sectionBackground = await section.evaluate(node => getComputedStyle(node).backgroundColor);
  await allSections.click();
  await expect(allSections).toHaveAttribute('aria-pressed', 'true');
  await expect(allSections).toHaveCSS('background-color', sectionBackground);
  await expect(allSections).toHaveCSS('box-shadow', 'none');
  await expect(section).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.documentation-case:visible')).toHaveCount(1);
  await page.getByRole('searchbox', { name: 'Поиск в документации' }).clear();
  await page.getByRole('combobox', { name: 'Право', exact: true }).selectOption('');
  await page.getByRole('combobox', { name: 'Назначение', exact: true }).selectOption('permissions');
  await expect(page.locator('.documentation-case:visible')).toHaveCount(1);
  await page.locator('.documentation-case:visible summary').click();
  await expect(page.getByRole('heading', { name: 'Условия теста', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'У пользователя нет права на запись значения тега.', exact: true })).toBeVisible();
  const accessTag = page.getByRole('list', { name: 'Необходимый доступ', exact: true }).getByRole('listitem');
  await expect(accessTag).toHaveCSS('border-radius', '4px');
  for (const theme of ['light-mode', 'dark-mode']) {
    await page.evaluate(theme => document.documentElement.className = theme, theme);
    for (const width of [360, 768, 1280, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const tag = await accessTag.boundingBox();
      const card = await page.locator('.documentation-case:visible').boundingBox();
      expect(tag && card && tag.x >= card.x && tag.x + tag.width <= card.x + card.width).toBe(true);
    }
  }
  await expect(page.locator('.documentation-case:visible')).not.toContainText('Меняет права или группу');
  await expect(accessTag).toHaveText(['Администратор: подготовка, очистка']);
  await expect(page.locator('.documentation-case:visible')).not.toContainText('Учётные записи user и admin определены сценарием.');
  await page.getByRole('button', { name: 'Выбрать для запуска', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'Запрет записи без права', exact: true })).toBeChecked();
  await expect(page.getByRole('combobox', { name: 'Назначение', exact: true })).toHaveValue('permissions');
  expect(starts).toBe(1);
  expect(conditionalRequests).toBeGreaterThan(0);
  expect(errors).toEqual([]);
});

test('Test conditions separate expected results from preparation and cleanup', async ({ page }) => {
  const source = JSON.parse(readFileSync('docs/cases.json', 'utf8')).cases.find((item: { id: string }) => item.id === 'case-0061');
  const catalog = {
    version: 'conditions', role: 'user', sections: { tags: 'Теги' }, purposes: { permissions: 'Проверки прав доступа' },
    permissions: { administrator: 'Администратор', 'project.access': 'Доступ к проекту', 'tag.write': 'Запись значения тега' },
    cases: [{ ...source, title: 'Запрет записи тега без права', project: 'permissions', access: source.access.user,
      requirements: { permissions: source.access.user.requires, adminStages: source.access.user.adminStages },
      file: 'rights.spec.ts', location: 'tests/rights.spec.ts:150' }],
  };
  await mockBootstrap(page, { user: catalog, admin: { ...catalog, role: 'admin' } });
  await page.routeWebSocket('**/api/updates*', () => {});
  await page.goto(`${url}/#documentation`);
  await page.getByRole('combobox', { name: 'Назначение', exact: true }).selectOption('permissions');
  const card = page.locator('.documentation-case:visible');
  await card.locator('summary').click();
  await expect(card.getByRole('list', { name: 'Необходимый доступ', exact: true }).getByRole('listitem')).toHaveText(['Администратор']);
  await expect(card.getByRole('heading', { name: 'Условия теста', exact: true })).toBeVisible();
  await expect(card.getByRole('columnheader')).toHaveText(['Условие', 'Ожидаемый результат']);
  await expect(card.getByRole('cell')).toHaveText(source.conditions.flatMap((row: { condition: string; expected: string }) => [row.condition, row.expected]));
  await expect(card.getByRole('heading', { name: /^(Тест пройден|Тест провален|Шаги)$/ })).toHaveCount(0);
  await expect(card.getByRole('heading', { name: 'Подготовка и очистка', exact: true })).toHaveCount(0);
  await expect(card.getByRole('heading', { name: 'Подготовка', exact: true })).toBeVisible();
  await expect(card.getByRole('heading', { name: 'Очистка', exact: true })).toBeVisible();
  await expect(card).toContainText(source.preparation);
  await expect(card).toContainText(source.cleanup);
  await expect(card).not.toContainText('Меняет права или группу');
  await expect(card.getByRole('heading', { name: 'Должны отсутствовать', exact: true })).toHaveCount(0);
  for (const theme of ['light-mode', 'dark-mode']) {
    await page.evaluate(theme => document.documentElement.className = theme, theme);
    for (const width of [360, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const columns = await card.locator('.case-preparation').evaluate(node => getComputedStyle(node).gridTemplateColumns.split(' ').length);
      expect(columns).toBe(width === 360 ? 1 : 2);
    }
  }
  await page.getByRole('searchbox', { name: 'Поиск в документации' }).fill(source.conditions[0].condition);
  await expect(card).toBeVisible();
});

test('Every documented case uses the conditions layout for both roles', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const source = JSON.parse(readFileSync('docs/cases.json', 'utf8')).cases;
  await page.goto(`${url}/#documentation`);
  for (const role of ['user', 'admin']) {
    await page.getByRole('link', { name: 'Запуск', exact: true }).click();
    await page.getByRole('combobox', { name: 'Роль', exact: true }).selectOption(role);
    await page.getByRole('link', { name: 'Документация', exact: true }).click();
    await page.getByRole('combobox', { name: 'Назначение', exact: true }).selectOption('');
    const cards = page.locator('.documentation-case');
    await expect(cards).toHaveCount(source.length);
    for (const theme of ['light-mode', 'dark-mode']) {
      await page.evaluate(theme => document.documentElement.className = theme, theme);
      const colors = await page.locator('.case-kind').evaluateAll(nodes => [...new Set(nodes.map(node => getComputedStyle(node).color))]);
      expect(colors).toHaveLength(4);
    }
    if (role === 'admin') await expect(cards.first().locator('.permission-tag')).toHaveText(['Доступ к проекту']);
    const contents = await cards.evaluateAll(nodes => nodes.map(node => ({
      id: (node as HTMLElement).dataset.id,
      rows: node.querySelectorAll('.conditions-table tbody tr').length,
      headings: [...node.querySelectorAll('h3')].map(heading => heading.textContent),
    })));
    for (const item of source) {
      const card = contents.find(card => card.id === item.id);
      expect(card?.rows, item.id).toBe(item.conditions.length);
      expect(card?.headings, item.id).toEqual(expect.arrayContaining(['Условия теста', 'Подготовка', 'Очистка']));
      expect(card?.headings, item.id).not.toEqual(expect.arrayContaining(['Тест пройден']));
      expect(card?.headings, item.id).not.toEqual(expect.arrayContaining(['Тест провален']));
      expect(card?.headings, item.id).not.toEqual(expect.arrayContaining(['Шаги']));
      expect(card?.headings, item.id).not.toContain('Должны отсутствовать');
    }
  }
  expect(errors).toEqual([]);
});


test('Connection notifications stay visible offline and expire only after all connections recover', async ({ page }) => {
  await page.goto(url + '/#reports');
  await expect(page.locator('#runs .run').first()).toBeVisible();
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  const connection = async (source: string, online: boolean | null) => {
    await page.evaluate(async ({ source, online }) => {
      const modulePath = '/connection-notice.mjs';
      const { connectionStatus } = await import(modulePath);
      connectionStatus(source, online);
    }, { source, online });
  };
  const toast = page.locator('#connection-notice');
  await expect(toast).toBeHidden();
  await connection('probe-main', false);
  await page.clock.runFor(60_000);
  await expect(toast).toBeVisible();
  await expect(toast).toContainText('Нет связи');
  const bounds = await toast.boundingBox();
  expect(bounds!.y).toBe(16);
  expect(bounds!.x + bounds!.width).toBe(page.viewportSize()!.width - 16);
  await connection('probe-storage', false);
  await connection('probe-main', true);
  await expect(toast).toContainText('Нет связи');
  await connection('probe-storage', true);
  await expect(toast).toHaveText('Связь восстановлена');
  await page.clock.runFor(3999);
  await expect(toast).toBeVisible();
  await page.clock.runFor(1);
  await expect(toast).toBeHidden();
  await connection('probe-storage', false);
  await connection('probe-storage', null);
  await expect(toast).toBeHidden();
});

test('Storage modal measures live only while open and reconnects without polling', async ({ page, context }, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const sockets: WebSocketRoute[] = [];
  let closed = 0;
  let reads = 0;
  let recalculations = 0;
  let submitted!: (route: Route) => void;
  const requested = new Promise<Route>(resolve => { submitted = resolve; });
  const unknown = {
    token: 'storage-first', revision: 1, settings: { maxBytes: 8192 },
    runs: [{ id: latestId, bytes: null, fileCount: null }],
    bytes: 0, savedBytes: 0, temporaryBytes: 0, fileCount: 0,
    unknownRuns: 1, storageComplete: false, unreadable: false,
  };
  const idle = { status: 'idle', completed: 0, total: 0, mode: 'missing' };
  const running = { status: 'running', completed: 0, total: 1, mode: 'full' };
  const completed = { ...running, status: 'completed', completed: 1 };
  await context.routeWebSocket('**/api/updates*', socket => {
    if (new URL(socket.url()).searchParams.get('scope') === 'storage') {
      sockets.push(socket);
      socket.onClose(() => closed++);
    }
  });
  await context.route('**/api/storage', route => {
    reads++;
    return route.fulfill({ json: { state: { ...unknown, token: reads === 1 ? unknown.token : 'storage-restarted' }, job: idle } });
  });
  await context.route('**/api/storage/recalculate', route => {
    recalculations++;
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({});
    expect(route.request().headers()['content-type']).toBe('application/json');
    expect(route.request().headers()['x-report-token']).toBe(reads === 1 ? 'storage-first' : 'storage-restarted');
    if (recalculations === 1) submitted(route);
    else return route.fulfill({ status: 202, json: { job: running } });
  });
  await page.route('**/api/bootstrap', async route => {
    const data = await (await route.fetch()).json();
    await route.fulfill({ json: { ...data, state: { ...data.state, runs: data.state.runs.map((run: object) => ({ ...run, bytes: null })) } } });
  });
  await page.goto(url);
  await expect(page.locator('.run-meta').first()).toContainText('Размер не рассчитан');
  expect(reads).toBe(0);
  const open = page.getByRole('button', { name: 'Хранилище', exact: true });
  await open.focus();
  await page.keyboard.press('Enter');
  const storage = page.getByRole('dialog', { name: 'Хранилище', exact: true });
  try {
    await expect(storage.getByRole('heading', { name: 'Хранилище', exact: true })).toBeVisible();
    await expect(page).toHaveURL(url + '/');
    await expect(storage.locator('#storage-label')).toHaveText('— / 8.0 КиБ');
    await expect(storage.locator('#storage-files')).toBeHidden();
    await expect(storage.locator('#storage-incomplete')).toBeHidden();
    await expect(storage.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');
    await expect(storage.locator('#storage-measured')).toBeHidden();
    const recalculate = storage.getByRole('button', { name: 'Пересчитать', exact: true });
    await expect(recalculate).toBeEnabled();
    await expect(storage.locator('#storage-busy')).toBeVisible();
    await expect.poll(() => sockets.length).toBe(1);
    await page.clock.install();
    await page.clock.runFor(30_000);
    expect(reads).toBe(1);
    const partial = { ...unknown, revision: 2, bytes: 1024, savedBytes: 768, temporaryBytes: 256, fileCount: 3,
      runs: [{ id: latestId, bytes: 1024, fileCount: 3, storageMeasuredAt: Date.now() }], unknownRuns: 0, unreadable: true };
    sockets[0].send(JSON.stringify({ type: 'snapshot', data: { state: partial, runner: { status: 'idle' }, storage: running } }));
    await expect(storage.locator('#storage-label')).toHaveText('1.0 КиБ / 8.0 КиБ');
    await expect(storage.getByRole('status', { name: 'Идёт пересчёт', exact: true })).toBeVisible();
    await expect(storage.locator('#storage-files')).toHaveText('Файлов: 3');
    await expect(storage.locator('#storage-incomplete')).toContainText('Некоторые файлы недоступны');
    await expect(recalculate).toBeDisabled();
    const ready = { ...partial, revision: 3, bytes: 4096, savedBytes: 3072, temporaryBytes: 1024,
      fileCount: 4, storageComplete: true, unreadable: false };
    sockets[0].send(JSON.stringify({ type: 'state', data: ready }));
    sockets[0].send(JSON.stringify({ type: 'storage', data: completed }));
    await expect(storage.locator('#storage-label')).toHaveText('4.0 КиБ / 8.0 КиБ');
    await expect(storage.locator('#storage-files')).toHaveText('Файлов: 4');
    await expect(storage.locator('#storage-incomplete')).toBeEmpty();
    await expect(storage.locator('#storage-measured')).toContainText('Последнее измерение:');
    await expect(storage.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '4096');
    const widths = await page.evaluate(() => ({
      saved: document.querySelector('#storage-saved')!.getBoundingClientRect().width,
      temporary: document.querySelector('#storage-temporary')!.getBoundingClientRect().width,
      track: document.querySelector('#storage-progress')!.getBoundingClientRect().width,
    }));
    expect(widths.saved / widths.track).toBeCloseTo(0.375, 2);
    expect(widths.temporary / widths.track).toBeCloseTo(0.125, 2);
    await page.screenshot({ path: testInfo.outputPath('storage.png') });
    await expect(recalculate).toBeEnabled();
    await recalculate.focus();
    await page.keyboard.press('Enter');
    const manual = await requested;
    await expect(recalculate).toBeDisabled();
    sockets[0].send(JSON.stringify({ type: 'storage', data: running }));
    await expect(storage.getByRole('status', { name: 'Идёт пересчёт', exact: true })).toBeVisible();
    sockets[0].send(JSON.stringify({ type: 'storage', data: completed }));
    await manual.fulfill({ status: 202, json: { job: running } });
    await expect(recalculate).toBeEnabled();
    await expect(storage.locator('#storage-busy')).toBeHidden();
    sockets[0].close({ code: 1012, reason: 'restart' });
    await expect(page.locator('#connection-notice')).toBeVisible();
    await expect(page.locator('#connection-notice')).toContainText('Нет связи');
    await expect(recalculate).toBeDisabled();
    await expect(storage.locator('#storage-label')).toHaveText('4.0 КиБ / 8.0 КиБ');
    await page.clock.runFor(500);
    await expect.poll(() => sockets.length).toBe(2);
    await expect(page.locator('#connection-notice')).toHaveText('Связь восстановлена');
    await expect(recalculate).toBeEnabled();
    expect(reads).toBe(2);
    await recalculate.click();
    await expect(storage.getByRole('status', { name: 'Идёт пересчёт', exact: true })).toBeVisible();
    expect(recalculations).toBe(2);
    for (const [theme, background] of [['dark-mode', 'rgb(18, 18, 18)'], ['light-mode', 'rgb(255, 255, 255)']]) {
      await page.evaluate(value => localStorage.setItem('theme', value), theme);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(page.locator('body')).toHaveCSS('background-color', background);
      await page.setViewportSize({ width: 360, height: 800 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    const beforeClose = closed;
    await storage.getByRole('button', { name: 'Закрыть хранилище' }).click();
    await expect(storage).not.toBeVisible();
    await expect(open).toBeFocused();
    await expect.poll(() => closed).toBe(beforeClose + 1);
    await page.clock.runFor(30_000);
    expect(reads).toBe(2);
    await open.click();
    await expect(storage).toBeVisible();
    await expect.poll(() => sockets.length).toBe(3);
    expect(reads).toBe(3);
    await page.mouse.click(1, 1);
    await expect(storage).not.toBeVisible();
  } finally { if (await storage.isVisible()) await storage.getByRole('button', { name: 'Закрыть хранилище' }).click(); }
  expect(errors).toEqual([]);
});

test('Storage keeps live file sizes and controls stable while a writer updates results', async ({ page }) => {
  const modulePath = pathToFileURL(resolve('scripts/report-history.mjs')).href;
  const { acquireLock, inside } = await import(modulePath);
  const release = await acquireLock(root);
  const id = '20261126T120000000Z-0000000c';
  const directory = join(root, 'runs', id);
  const manifest = join(directory, 'run.json');
  const artifact = join(directory, 'results', 'data.bin');
  const data = { managedBy: 'scada-playwright-html-v1', id, started: Date.now(), status: 'running', total: 1 };
  const messages: { type: string; data: { temporaryBytes: number; unknownRuns: number } }[] = [];
  page.on('websocket', socket => {
    if (new URL(socket.url()).searchParams.get('scope') === 'storage') {
      socket.on('framereceived', frame => messages.push(JSON.parse(String(frame.payload))));
    }
  });
  const storage = page.getByRole('dialog', { name: 'Хранилище', exact: true });
  try {
    mkdirSync(join(directory, 'results'), { recursive: true });
    writeFileSync(artifact, Buffer.alloc(4096));
    writeFileSync(manifest, JSON.stringify(data));
    await page.goto(url + '/#reports');
    await page.getByRole('button', { name: 'Хранилище', exact: true }).click();
    await expect.poll(() => messages.filter(message => message.type === 'state').at(-1)?.data.temporaryBytes || 0).toBeGreaterThan(4096);
    await expect(storage.getByRole('button', { name: 'Пересчитать', exact: true })).toBeEnabled();
    await expect(storage.locator('#storage-busy')).toBeHidden();
    const start = messages.length;
    await page.evaluate(() => {
      const button = document.querySelector<HTMLButtonElement>('#storage-recalculate')!;
      const spinner = document.querySelector<HTMLElement>('#storage-busy')!;
      document.documentElement.dataset.storageFlickered = 'false';
      new MutationObserver(() => {
        if (button.disabled || !spinner.hidden) document.documentElement.dataset.storageFlickered = 'true';
      }).observe(button.parentElement!, { subtree: true, attributes: true, attributeFilter: ['disabled', 'hidden'] });
    });
    for (const bytes of [8192, 12288, 16384]) {
      writeFileSync(artifact, Buffer.alloc(bytes));
      writeFileSync(manifest, JSON.stringify({ ...data, total: bytes }));
      await expect.poll(() => messages.filter(message => message.type === 'state').at(-1)?.data.temporaryBytes || 0).toBeGreaterThan(bytes);
    }
    expect(messages.slice(start).filter(message => message.type === 'storage' || message.type === 'runner')).toEqual([]);
    expect(messages.slice(start).filter(message => message.type === 'state').every(message => message.data.temporaryBytes > 0 && message.data.unknownRuns === 0)).toBe(true);
    await expect(page.locator('html')).toHaveAttribute('data-storage-flickered', 'false');
    expect(JSON.parse(readFileSync(manifest, 'utf8')).storage).toBeUndefined();
  } finally {
    if (await storage.isVisible()) await storage.getByRole('button', { name: 'Закрыть хранилище', exact: true }).click();
    inside(root, directory);
    rmSync(directory, { recursive: true, force: true });
    await release();
  }
});

test('Report retention settings, pinning and deletion', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  await expect(page.locator('.run')).toHaveCount(2);
  await expect(page.getByRole('heading', { name: 'Прогоны SCADA' })).toHaveCount(0);
  await expect(page.getByText('Прочие файлы', { exact: true })).toHaveCount(0);
  await expect(page.locator('#reports-view [role=progressbar]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Хранилище', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Сохранение шрифта', exact: true })).toBeVisible();
  const clickable = page.locator(`[data-id="${oldId}"]`);
  const opened = page.context().waitForEvent('page');
  await clickable.locator('.run-heading').click({ button: 'middle', position: { x: 10, y: 10 } });
  const report = await opened;
  await expect(report).toHaveURL(`${url}/runs/${oldId}/html/index.html`);
  await report.close();
  await clickable.locator('.run-heading').click({ position: { x: 10, y: 10 } });
  await expect(page).toHaveURL(`${url}/runs/${oldId}/html/index.html`);
  await page.goBack();
  await expect(clickable).toBeVisible();
  const oldManifest = join(root, 'runs', oldId, 'run.json');
  const original = readFileSync(oldManifest, 'utf8');
  const { acquireLock } = await import(pathToFileURL(resolve('scripts/report-history.mjs')).href);
  const release = await acquireLock(root);
  try {
    mkdirSync(join(root, 'runs', oldId, 'results'), { recursive: true });
    mkdirSync(join(root, 'runs', oldId, 'html', 'extra'), { recursive: true });
    writeFileSync(join(root, 'runs', oldId, 'results', 'trace.zip'), 'trace');
    writeFileSync(join(root, 'runs', oldId, 'html', 'extra', 'runtime.txt'), 'temporary');
    writeFileSync(oldManifest, JSON.stringify({ ...JSON.parse(original), status: 'running' }));
    const allFilter = page.getByRole('button', { name: /^Все/ });
    await allFilter.focus();
    await page.getByRole('button', { name: 'Обновить', exact: true }).click();
    await allFilter.focus();
    await expect(clickable).toContainText('Выполняется');
    await expect(allFilter).toBeFocused();
    await clickable.locator('summary').click();
    await expect(clickable.locator('.run-diagnostics')).toHaveCount(0);
    await expect(clickable.locator('a[download]')).toHaveCount(0);
  } finally {
    writeFileSync(oldManifest, original);
    await release();
  }
  const storageState = await (await page.request.get(url + '/api/storage')).json();
  const recalculated = await page.request.post(url + '/api/storage/recalculate', { data: {}, headers: { 'X-Report-Token': storageState.state.token, Origin: url } });
  expect(recalculated.status()).toBe(202);
  await expect(clickable.locator('.run-diagnostics')).toHaveCount(0);
  await expect(clickable.getByRole('link', { name: /runtime.txt/ })).toHaveCount(0);
  expect(await (await page.request.get(`${url}/runs/${oldId}/html/extra/runtime.txt`)).text()).toBe('temporary');
  for (const [theme, background] of [['dark-mode', 'rgb(18, 18, 18)'], ['light-mode', 'rgb(255, 255, 255)']]) {
    await page.evaluate(value => localStorage.setItem('theme', value), theme);
    await page.reload();
    await expect(page.locator('body')).toHaveCSS('background-color', background);
  }

  await page.getByRole('button', { name: 'С ошибками' }).click();
  await expect(page.locator('.run')).toHaveCount(1);
  await page.getByRole('button', { name: /^Все/ }).click();
  await page.getByRole('searchbox').fill('руководства');
  await expect(page.locator('.run')).toHaveCount(1);
  await expect(page.locator('.run')).toHaveAttribute('data-id', latestId);
  await page.getByRole('searchbox').fill('  РУКОВОДСТВА  ');
  await expect(page.locator('.run')).toHaveCount(1);
  await page.getByRole('searchbox').fill(oldId);
  await expect(page.locator('.run')).toHaveAttribute('data-id', oldId);
  await page.getByRole('searchbox').fill('a1b2c3d');
  await expect(page.locator('.run')).toHaveAttribute('data-id', oldId);
  await page.getByRole('searchbox').fill('Настройки');
  await expect(page.locator('.run')).toHaveAttribute('data-id', oldId);
  await page.getByRole('button', { name: 'Успешные' }).click();
  await expect(page.getByText('Прогоны не найдены', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /^Все/ }).click();
  await expect(page.locator('.run')).toHaveAttribute('data-id', oldId);
  await page.getByRole('searchbox').fill('Несуществующий отчёт');
  await expect(page.locator('.run')).toHaveCount(0);
  await page.getByRole('searchbox').clear();
  await expect(page.locator('.run')).toHaveCount(2);
  await expect(page.getByPlaceholder('Найти отчёт')).toBeVisible();

  await page.getByRole('button', { name: 'Настройки хранения', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Хранение отчётов' });
  await settings.getByLabel('Количество прогонов').fill('1');
  await settings.getByLabel('Сохранять последних полных баз').fill('0');
  await settings.getByLabel('Лимит места, ГиБ').fill('0.01');
  await settings.getByLabel('Автоматическая очистка после прогона').uncheck();
  await settings.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(settings).toBeHidden();
  expect(JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8')).maxRuns).toBe(1);
  await expect(page.locator('.run')).toHaveCount(2);
  await page.getByRole('button', { name: 'Настройки хранения', exact: true }).click();
  await expect(settings.getByLabel('Лимит места, ГиБ')).toHaveValue('0.01');
  await expect(settings.getByLabel('Автоматическая очистка после прогона')).not.toBeChecked();
  await settings.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(settings).toBeHidden();

  const old = page.locator(`[data-id="${oldId}"]`);
  await old.getByRole('button', { name: 'Закрепить', exact: true }).click();
  await expect(old.getByRole('button', { name: 'Удалить', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Очистить', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('удалять нечего');
  await old.getByRole('button', { name: 'Открепить', exact: true }).click();
  await page.getByRole('button', { name: 'Очистить', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: 'Удалить прогон?' });
  await expect(confirmation).toContainText('Сохранение шрифта');
  await confirmation.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(page.locator('.run')).toHaveCount(2);
  await page.getByRole('button', { name: 'Очистить', exact: true }).click();
  await confirmation.getByRole('button', { name: 'Удалить', exact: true }).click();
  await expect(page.locator('.run')).toHaveCount(1);

  const latest = page.locator(`[data-id="${latestId}"]`);
  await latest.locator('summary').click();
  await expect(latest.getByRole('link', { name: /заметка.txt/ })).toHaveCount(0);
  expect(await (await page.request.get(`${url}/runs/${latestId}/html/extra/заметка.txt`)).text()).toBe('Сохранённый файл');
  await latest.getByRole('button', { name: 'Удалить', exact: true }).click();
  await confirmation.getByRole('button', { name: 'Удалить', exact: true }).click();
  await expect(page.getByText('Прогоны не найдены', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('Interrupted report cards retain diagnostics without duplicating execution results', async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const id = '20261120T000000000Z-00000003';
  const directory = join(root, 'runs', id);
  mkdirSync(join(directory, 'results'), { recursive: true });
  writeFileSync(join(directory, 'results', 'ответ.txt'), 'Сохранённое вложение');
  writeFileSync(join(directory, 'run.json'), JSON.stringify({
    managedBy: 'scada-playwright-html-v1', id, started: Date.now(), status: 'running',
    name: 'Проверка прерывания', total: 4, kind: 'selection',
    tests: [
      { id: 'one', title: 'Открыть список', project: 'user', status: 'passed', duration: 1200, attachments: [{ name: 'Ответ сервера', path: 'results/ответ.txt' }] },
      { id: 'two', title: 'Сохранить имя', project: 'user', status: 'failed', duration: 5000, errors: ['Ожидалось сохранённое имя <script>'], attachments: [] },
      { id: 'three', title: 'Открыть форму', project: 'user', status: 'running', attachments: [] },
      { id: 'four', title: 'Закрыть форму', project: 'user', status: 'notRun', attachments: [] },
    ],
  }));
  await page.goto(url);
  const card = page.locator(`[data-id="${id}"]`);
  await expect(card).toContainText('Прерван');
  await expect(card.getByText('HTML-отчёт не сформирован', { exact: true })).toBeVisible();
  await expect(card.locator('summary')).toHaveText('Диагностика');
  await card.locator('.run-title').click();
  await expect(card.locator('details')).toHaveAttribute('open', '');
  await expect(card.locator('.test-status, .test-results')).toHaveCount(0);
  await expect(card.locator('.diagnostic-test-name')).toHaveText(['Сохранить имя', 'Открыть форму']);
  await expect(card.locator('.diagnostic-test-status')).toHaveText(['Ошибка', 'Прерван']);
  await expect(card.getByRole('button', { name: 'Открыть', exact: true })).toHaveCount(2);
  await expect(card.getByRole('button', { name: 'Открыть', exact: true }).first()).toBeDisabled();
  await expect(card.locator('.diagnostic-test').last()).toHaveCSS('border-bottom-width', '0px');
  await expect(card).not.toContainText('Ожидалось сохранённое имя');
  await expect(card.locator('summary')).toHaveText('Диагностика');
  const downloading = page.waitForEvent('download');
  await card.getByRole('button', { name: 'Скачать отчёт', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Архив', exact: true }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe(`${id}-archive.zip`);
  expect(await download.failure()).toBeNull();
  await page.screenshot({ path: testInfo.outputPath('partial-results.png'), fullPage: true });
  await page.reload();
  await card.locator('summary').click();
  await expect(card.locator('.test-status, .test-results')).toHaveCount(0);
  const state = await (await page.request.get(`${url}/api/state`)).json();
  expect(state.runs.find((run: { id: string }) => run.id === id).tests.map((item: { status: string }) => item.status))
    .toEqual(['passed', 'failed', 'interrupted', 'notRun']);
  expect(errors).toEqual([]);
});

test('Interrupted traces recover into a separate ZIP and enable downloads', async ({ page, browser }) => {
  test.setTimeout(60_000);
  const id = '20261217T000000000Z-00000007';
  const directory = join(root, 'runs', id);
  const recording = join(directory, 'results', '.playwright-artifacts-0', 'traces');
  mkdirSync(recording, { recursive: true });
  const originalZip = join(directory, 'source.zip');
  await recordTrace(browser, originalZip);
  const { yauzl } = createRequire(resolve('package.json'))('playwright-core/lib/utilsBundle');
  const zip = await new Promise<any>((accept, reject) => yauzl.fromBuffer(readFileSync(originalZip), { lazyEntries: true }, (error: Error | null, zip: unknown) => error ? reject(error) : accept(zip)));
  await new Promise<void>((accept, reject) => {
    zip.on('error', reject);zip.on('end', accept);
    zip.on('entry', (entry: { fileName: string }) => zip.openReadStream(entry, (error: Error | null, stream: NodeJS.ReadableStream) => {
      if (error) return reject(error);
      const chunks: Buffer[] = [];stream.on('data', chunk => chunks.push(Buffer.from(chunk)));stream.on('error', reject);
      stream.on('end', () => {
        const name = entry.fileName.endsWith('.trace') ? 'one.trace' : entry.fileName.endsWith('.network') ? 'one.network' : entry.fileName;
        if (name.startsWith('resources/') || /^one\.(trace|network)$/.test(name)) {
          const target = join(recording, name);
          mkdirSync(join(target, '..'), { recursive: true });
          writeFileSync(target, Buffer.concat(chunks));
        }
        zip.readEntry();
      });
    }));zip.readEntry();
  });
  rmSync(originalZip);
  const original = readFileSync(join(recording, 'one.trace'));
  writeFileSync(join(directory, 'run.json'), JSON.stringify({ managedBy: 'scada-playwright-html-v1', id,
    started: Date.now(), status: 'interrupted', reportReady: false, name: 'Проверка восстановления',
    tests: [{ id: 'one', title: 'Проверка диагностики', status: 'interrupted', retry: 0, attachments: [] }] }));
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${url}/#reports`);
  const card = page.locator(`[data-id="${id}"]`);
  const trigger = card.getByRole('button', { name: 'Скачать отчёт', exact: true });
  await trigger.click();
  const menu = page.locator('#report-download');
  const traces = menu.getByRole('menuitem', { name: 'Только трейсы', exact: true });
  await expect(traces).toBeDisabled();
  await traces.click({ force: true });
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await trigger.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: 'Архив', exact: true })).toBeFocused();
  const downloading = page.waitForEvent('download');
  await page.keyboard.press('Enter');
  expect((await downloading).suggestedFilename()).toBe(`${id}-archive.zip`);
  await card.locator('summary').click();
  await expect(card.getByRole('link', { name: 'Открыть', exact: true })).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Открыть', exact: true })).toBeDisabled();
  await expect(card.locator('.diagnostic-test-actions').getByRole('button', { name: 'Скачать', exact: true })).toBeDisabled();
  const recoveryBounds = await card.locator('.diagnostic-test-recovery').boundingBox();
  const statusBounds = await card.locator('.diagnostic-test-status').boundingBox();
  expect(recoveryBounds!.x - statusBounds!.x - statusBounds!.width).toBeCloseTo(16, 0);
  const controlsBounds = await card.locator('.diagnostic-test-actions').boundingBox();
  expect(controlsBounds!.x - recoveryBounds!.x - recoveryBounds!.width).toBeCloseTo(16, 0);
  await expect(card.getByRole('button', { name: 'Восстановить', exact: true })).toHaveCSS('border-top-width', '0px');
  await card.getByRole('button', { name: 'Восстановить', exact: true }).click();
  await expect(card.locator('.diagnostic-test-status')).toHaveText('Частично восстановлен');
  await expect(card.locator('.run-meta')).toContainText('Прерван');
  await expect(card.getByRole('button', { name: 'Восстановить', exact: true })).toHaveCount(0);
  expect(readFileSync(join(recording, 'one.trace'))).toEqual(original);
  const opened = page.context().waitForEvent('page');
  await card.getByRole('link', { name: 'Открыть', exact: true }).click();
  const viewer = await opened;
  try {
    await expect(viewer).toHaveTitle(/Trace Viewer/);
    await expect(viewer.getByRole('treeitem', { name: /Set content/ })).toBeVisible();
    await expect(viewer.getByText('Could not load trace', { exact: false })).toHaveCount(0);
    await expect(page).toHaveURL(`${url}/#reports`);
  } finally { await viewer.close(); }
  const single = page.waitForEvent('download');
  await card.locator('.diagnostic-test-actions').getByRole('link', { name: 'Скачать', exact: true }).click();
  expect(await (await single).failure()).toBeNull();
  await trigger.click();
  await expect(traces).toBeEnabled();
  await expect(menu.getByRole('menuitem')).toHaveCount(2);
  await page.keyboard.press('Escape');
  await page.reload();
  await card.locator('summary').click();
  await expect(card.locator('.diagnostic-test-status')).toHaveText('Частично восстановлен');
  await page.setViewportSize({ width: 360, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test('A diagnostic-only run opens its trace and downloads its remaining files', async ({ page, browser }) => {
  const id = '20261120T000000000Z-00000004';
  const directory = join(root, 'runs', id);
  const result = join(directory, 'results', 'Проверка входа');
  mkdirSync(result, { recursive: true });
  await recordTrace(browser, join(result, 'trace.zip'));
  writeFileSync(join(result, 'error-context.md'), 'Диагностика прерванного запуска');
  writeFileSync(join(directory, 'run.json'), JSON.stringify({ managedBy: 'scada-playwright-html-v1', id,
    started: Date.now(), ended: Date.now(), status: 'interrupted', name: 'Прерванный запуск', total: 102 }));
  await page.goto(url);
  const card = page.locator(`[data-id="${id}"]`);
  await expect(card.getByText('HTML-отчёт не сформирован', { exact: true })).toBeVisible();
  await expect(card.locator('summary')).toHaveText('Диагностика');
  await card.locator('.run-title').click();
  await expect(card.getByText('Проверка входа/trace.zip', { exact: false })).toBeVisible();
  const opened = page.context().waitForEvent('page');
  await card.getByRole('link', { name: 'Открыть trace', exact: true }).click();
  const viewer = await opened;
  try {
    const loaded = await viewer.waitForResponse(response => response.url().includes('/trace/contexts?') && response.status() === 200);
    expect(await loaded.json()).toBeTruthy();
    await expect(viewer).toHaveTitle(/Trace Viewer/);
    await expect(viewer.getByText('Could not load trace', { exact: false })).toHaveCount(0);
  } finally { await viewer.close(); }
  const downloading = page.waitForEvent('download');
  await card.getByRole('button', { name: 'Скачать отчёт', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Архив', exact: true }).click();
  const download = await downloading;
  expect(await download.failure()).toBeNull();
  expect(download.suggestedFilename()).toBe(`${id}-archive.zip`);
});

test('Failed traces download together and open from a dropped bundle', async ({ page, browser }) => {
  const id = '20261214T000000000Z-00000001';
  const directory = join(root, 'runs', id);
  const trace = join(directory, 'results', 'first', 'trace.zip');
  const retry = join(directory, 'results', 'first-retry1', 'trace.zip');
  for (const path of [trace, retry]) {
    mkdirSync(join(path, '..'), { recursive: true });
    await recordTrace(browser, path);
  }
  writeFileSync(join(directory, 'run.json'), JSON.stringify({ managedBy: 'scada-playwright-html-v1', id,
    started: Date.now(), ended: Date.now(), status: 'failed', name: 'Проверка отчёта', total: 1,
    tests: [{ id: 'one', title: 'Сохранение отчёта', project: 'user', status: 'failed', attachments: [],
      failedTraces: [{ path: 'results/first/trace.zip', retry: 0 }, { path: 'results/first-retry1/trace.zip', retry: 1 }] }],
  }));
  const { yazl } = createRequire(resolve('package.json'))('playwright-core/lib/utilsBundle');
  const report = new yazl.ZipFile();
  report.addBuffer(Buffer.from(JSON.stringify({ files: [{ fileId: 'one' }] })), 'report.json');
  report.addBuffer(Buffer.from(JSON.stringify({ tests: [{ testId: 'one', title: 'Сохранение отчёта', projectName: 'user', outcome: 'unexpected',
    results: [0, 1].map(retry => ({ status: 'failed', retry, attachments: [{ name: 'trace', path: `data/a${retry}.zip` }] })) }] })), 'one.json');
  const chunks: Buffer[] = [];
  const ready = new Promise<void>(resolve => { report.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk)); report.outputStream.on('end', resolve); });
  report.end();
  await ready;
  mkdirSync(join(directory, 'html', 'data'), { recursive: true });
  writeFileSync(join(directory, 'html', 'data', 'a0.zip'), readFileSync(trace));
  writeFileSync(join(directory, 'html', 'data', 'a1.zip'), readFileSync(retry));
  writeFileSync(join(directory, 'html', 'index.html'), `<template id="playwrightReportBase64">data:application/zip;base64,${Buffer.concat(chunks).toString('base64')}</template>`);
  mkdirSync(join(directory, 'html', 'extra', '.playwright-artifacts-0'), { recursive: true });
  writeFileSync(join(directory, 'html', 'extra', '.playwright-artifacts-0', 'frame.jpeg'), 'intermediate frame');
  rmSync(join(directory, 'results'), { recursive: true });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  const failedCard = page.locator(`[data-id="${id}"]`);
  await expect(failedCard.locator('summary')).toHaveText('Диагностика');
  await failedCard.locator('summary').click();
  await expect(failedCard.locator('.diagnostic-test-actions a')).toHaveCount(4);
  await expect(failedCard.locator('.diagnostic-tests')).toHaveCSS('border-top-width', '1px');
  const singleDownload = page.waitForEvent('download');
  await failedCard.getByRole('link', { name: 'Скачать · попытка 2', exact: true }).click();
  expect(await (await singleDownload).failure()).toBeNull();
  await page.locator(`[data-id="${id}"]`).getByRole('button', { name: 'Скачать отчёт', exact: true }).click();
  const downloadDialog = page.locator('#report-download');
  await downloadDialog.getByRole('menuitem').first().focus();
  await expect(downloadDialog).toBeVisible();
  await page.mouse.click(8, 8);
  await expect(downloadDialog).not.toBeVisible();
  await page.locator(`[data-id="${id}"]`).getByRole('button', { name: 'Скачать отчёт', exact: true }).click();
  const fullDownloadEvent = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: 'Архив', exact: true }).click();
  const fullDownload = await fullDownloadEvent;
  expect(await fullDownload.failure()).toBeNull();
  expect(fullDownload.suggestedFilename()).toBe(`${id}-report.zip`);
  await expect(page.locator('#report-download-options a')).toHaveCount(2);
  await page.locator(`[data-id="${id}"]`).getByRole('button', { name: 'Скачать отчёт', exact: true }).click();
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: 'Только трейсы', exact: true }).click();
  const download = await downloadEvent;
  expect(await download.failure()).toBeNull();
  expect(download.suggestedFilename()).toBe(`${id}-failed-traces.zip`);
  const path = await download.path();
  if (!path) throw new Error('Bundle not downloaded');
  await page.goto(`${url}/#diagnostics`);
  const transfer = await page.evaluateHandle(bytes => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], 'errors.zip', { type: 'application/zip' }));
    return data;
  }, [...readFileSync(path)]);
  const uploads: string[] = [];
  page.on('request', request => { if (request.method() === 'POST') uploads.push(request.url()); });
  await page.locator('#diagnostics-drop').dispatchEvent('drop', { dataTransfer: transfer });
  const choices = page.getByRole('dialog', { name: 'Выберите трейс', exact: true });
  await expect(choices.locator('li')).toHaveCount(2);
  await choices.getByRole('button', { name: 'Сохранение отчёта · user · попытка 2', exact: true }).click();
  const loaded = page.waitForResponse(response => response.url().includes('/trace/contexts?') && response.status() === 200);
  await page.getByRole('button', { name: 'В текущей вкладке', exact: true }).click();
  expect(await (await loaded).json()).toBeTruthy();
  await expect(page.frameLocator('#diagnostics-viewer iframe').getByText('Could not load trace', { exact: false })).toHaveCount(0);
  await expect(page.locator('html')).not.toHaveClass(/trace-restoring/);
  await page.goBack();
  await expect(page.locator('#diagnostics-recent .diagnostics-name')).toHaveText('test-2/trace.zip');
  expect(uploads).toEqual([]);
  expect(errors).toEqual([]);
  await transfer.dispose();
});

test('Diagnostics opens a complete HTML report with screenshots and traces', async ({ page }) => {
  test.setTimeout(90000);
  const id = '20261215T000000000Z-00000001';
  const directory = join(root, 'runs', id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'preview.spec.cjs'), `
    const { test, expect } = require('@playwright/test');
    test('Просмотр отчёта', async ({ page }) => {
      await page.setContent('<h1>Проверка вложений</h1>');
      expect(1).toBe(2);
    });
  `);
  const config = join(directory, 'preview.config.cjs');
  writeFileSync(config, `module.exports = {
    testDir: '.', testMatch: 'preview.spec.cjs', outputDir: 'results',
    reporter: [['html', { outputFolder: 'html', open: 'never' }]],
    use: { channel: 'chrome', trace: 'retain-on-failure', screenshot: 'only-on-failure', launchOptions: { args: ['--window-position=40,20'] } }
  };`);
  const result = spawnSync(process.execPath, [createRequire(resolve('package.json')).resolve('@playwright/test/cli'), 'test', '--config', config, '--headed', '--workers=1'], { encoding: 'utf8', timeout: 45000 });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(1);
  writeFileSync(join(directory, 'run.json'), JSON.stringify({ managedBy: 'scada-playwright-html-v1', id, started: Date.now(), status: 'failed', total: 1 }));
  await page.goto(url);
  const downloading = page.waitForEvent('download');
  await page.locator(`[data-id="${id}"]`).getByRole('link', { name: 'Скачать', exact: true }).click();
  const download = await downloading;
  const path = await download.path();
  if (!path) throw new Error('Report not downloaded');
  await page.goto(`${url}/#diagnostics`);
  const transfer = await page.evaluateHandle(bytes => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], 'report.zip', { type: 'application/zip' }));
    return data;
  }, [...readFileSync(path)]);
  await page.locator('#diagnostics-drop').dispatchEvent('drop', { dataTransfer: transfer });
  await page.getByRole('button', { name: 'В текущей вкладке', exact: true }).click();
  const report = page.frameLocator('#diagnostics-viewer iframe');
  await report.getByRole('link', { name: 'Просмотр отчёта', exact: true }).click();
  const screenshot = report.locator('img[src*="/data/"][src$=".png"]').first();
  await expect(screenshot).toBeVisible();
  await expect.poll(() => screenshot.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  expect(await report.locator('body').evaluate(() => { try { void parent.document; return false; } catch { return true; } })).toBe(true);
  await report.getByRole('link', { name: 'View Trace', exact: true }).click();
  await expect(report.getByText('Set content', { exact: true })).toBeVisible();
  await expect(report.getByText('Could not load trace', { exact: false })).toHaveCount(0);
  await page.reload();
  await expect(report.getByRole('link', { name: 'Просмотр отчёта', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Закрыть отчёт', exact: true }).click();
  await page.locator('#diagnostics-recent .diagnostics-open').click();
  const popupOpened = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'В новой вкладке', exact: true }).click();
  const popup = await popupOpened;
  try { await expect(popup.frameLocator('#diagnostics-viewer iframe').getByRole('link', { name: 'Просмотр отчёта', exact: true })).toBeVisible(); }
  finally { await popup.close(); }
  await transfer.dispose();
});

test('Diagnostics opens local traces and remembers one copy across reloads', async ({ page, browser }) => {
  const file = join(root, 'received.zip');
  await recordTrace(browser, file);
  const uploads: string[] = [];
  page.context().on('request', request => { if (request.method() === 'POST') uploads.push(request.url()); });
  await page.goto(`${url}/#diagnostics`);
  const drop = page.getByRole('button', { name: /Перетащите trace.zip/ });
  await expect(drop).toBeVisible();
  await expect(page.getByText('Недавних файлов пока нет.', { exact: true })).toBeVisible();
  const choosing = page.waitForEvent('filechooser');
  await drop.click();
  const chooser = await choosing;
  await chooser.setFiles(file);
  const choice = page.getByRole('dialog', { name: 'Открыть received.zip', exact: true });
  await expect(choice).toBeVisible();
  await expect(page.getByRole('button', { name: 'В текущей вкладке', exact: true })).toBeFocused();
  await choice.locator('header').click({ position: { x: 5, y: 5 } });
  await expect(choice).toBeVisible();
  await page.mouse.click(8, 8);
  await expect(choice).not.toBeVisible();
  await expect(drop).toBeEnabled();
  await expect(page.locator('#diagnostics-recent > li')).toHaveCount(0);
  for (const cancel of ['close', 'escape']) {
    await page.locator('#diagnostics-file').setInputFiles(file);
    await expect(choice).toBeVisible();
    if (cancel === 'escape') await page.keyboard.press('Escape');
    else await page.getByRole('button', { name: 'Закрыть выбор вкладки', exact: true }).click();
    await expect(choice).not.toBeVisible();
    await expect(drop).toBeEnabled();
  }
  await page.locator('#diagnostics-file').setInputFiles(file);
  const opened = page.context().waitForEvent('page');
  await page.getByRole('button', { name: 'В новой вкладке', exact: true }).click();
  const viewer = await opened;
  try {
    const response = await viewer.waitForResponse(response => response.url().includes('/trace/contexts?') && response.status() === 200);
    expect(await response.json()).toBeTruthy();
    await expect(viewer).toHaveTitle(/Trace Viewer/);
    await expect(viewer).toHaveURL(/#diagnostics\/trace\/[a-f0-9]{64}$/);
    await expect(viewer.locator('html')).not.toHaveClass(/trace-restoring/);
    await viewer.evaluate(() => { window.opener = null; });
    const restored = viewer.waitForResponse(response => response.url().includes('/trace/contexts?') && response.status() === 200);
    await viewer.reload();
    expect(await (await restored).json()).toBeTruthy();
    await expect(viewer.frameLocator('#diagnostics-viewer iframe').getByText('Проверка диагностики', { exact: true }).first()).toBeVisible();
  } finally { await viewer.close(); }
  await expect(page.locator('#diagnostics-recent > li')).toHaveCount(1);
  await page.reload();
  const recent = page.getByRole('button', { name: /received.zip/ }).first();
  await expect(recent).toBeVisible();
  const reopened = page.context().waitForEvent('page');
  await recent.click();
  await page.getByRole('button', { name: 'В новой вкладке', exact: true }).click();
  const second = await reopened;
  await second.waitForResponse(response => response.url().includes('/trace/contexts?') && response.status() === 200);
  await expect(second).toHaveTitle(/Trace Viewer/);
  await second.close();
  await expect(page.locator('#diagnostics-recent > li')).toHaveCount(1);
  const transfer = await page.evaluateHandle(bytes => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], 'received.zip', { type: 'application/zip' }));
    return data;
  }, [...readFileSync(file)]);
  const dropped = page.context().waitForEvent('page');
  await drop.dispatchEvent('drop', { dataTransfer: transfer });
  await page.getByRole('button', { name: 'В новой вкладке', exact: true }).click();
  const third = await dropped;
  await third.waitForResponse(response => response.url().includes('/trace/contexts?') && response.status() === 200);
  await expect(third).toHaveTitle(/Trace Viewer/);
  await third.close();
  await transfer.dispose();
  await expect(page.locator('#diagnostics-recent > li')).toHaveCount(1);
  await page.evaluate(() => { window.open = () => null; });
  await recent.click();
  await page.getByRole('button', { name: 'В новой вкладке', exact: true }).click();
  await expect(page.getByText('Новая вкладка заблокирована. Выберите «В текущей вкладке».', { exact: true })).toBeVisible();
  await recent.click();
  const embedded = page.waitForResponse(response => response.url().includes('/trace/contexts?') && response.status() === 200);
  await page.getByRole('button', { name: 'В текущей вкладке', exact: true }).click();
  expect(await (await embedded).json()).toBeTruthy();
  await expect(page.frameLocator('#diagnostics-viewer iframe').getByText('Проверка диагностики', { exact: true }).first()).toBeVisible();
  await expect(page).toHaveURL(/#diagnostics\/trace\/[a-f0-9]{64}$/);
  await page.keyboard.press('Escape');
  await expect(page.locator('#diagnostics-viewer')).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/#diagnostics$/);
  await expect(page.locator('#diagnostics-viewer')).not.toBeVisible();
  const forwardTrace = page.waitForResponse(response => response.url().includes('/trace/contexts?') && response.status() === 200);
  await page.goForward();
  expect(await (await forwardTrace).json()).toBeTruthy();
  await expect(page.locator('#diagnostics-viewer')).toBeVisible();
  const reloadedTrace = page.waitForResponse(response => response.url().includes('/trace/contexts?') && response.status() === 200);
  const worker = page.context().serviceWorkers().find(worker => worker.url().endsWith('/trace/sw.bundle.js'));
  if (!worker) throw new Error('Trace service worker is missing');
  await worker.evaluate(() => {
    const scope = globalThis as unknown as { FetchEvent: { prototype: { respondWith: (response: Promise<Response>) => void } }; releaseTraceData: () => void };
    const prototype = scope.FetchEvent.prototype;
    const original = prototype.respondWith;
    prototype.respondWith = function (response) {
      if (new URL((this as unknown as { request: Request }).request.url).pathname === '/trace/contexts') {
        prototype.respondWith = original;
        const pending = response;
        const gate = new Promise<void>(resolve => { scope.releaseTraceData = resolve; });
        response = gate.then(() => pending);
      }
      original.call(this, response);
    };
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect.poll(() => worker.evaluate(() => typeof (globalThis as unknown as { releaseTraceData?: () => void }).releaseTraceData)).toBe('function');
  try {
    await expect(page.locator('html')).toHaveClass(/trace-restoring/);
    await expect(page.locator('main')).not.toBeVisible();
  } finally {
    await worker.evaluate(() => (globalThis as unknown as { releaseTraceData: () => void }).releaseTraceData());
  }
  expect(await (await reloadedTrace).json()).toBeTruthy();
  await expect(page.locator('html')).not.toHaveClass(/trace-restoring/);
  await expect(page.locator('#diagnostics-viewer')).toBeVisible();
  await page.goBack();
  await expect(page.locator('#diagnostics-viewer')).not.toBeVisible();
  await page.getByRole('button', { name: 'Убрать received.zip из недавних', exact: true }).click();
  await expect(page.locator('#diagnostics-recent > li')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('#diagnostics-recent > li')).toHaveCount(0);
  await page.locator('#diagnostics-file').setInputFiles({ name: 'invalid.zip', mimeType: 'application/zip', buffer: Buffer.from('invalid archive') });
  await expect(page.locator('#notice')).toContainText('Не удалось открыть файл');
  await expect(page.locator('#diagnostics-choice')).not.toBeVisible();
  await expect(page.locator('html')).not.toHaveClass(/trace-restoring/);
  await expect(page.locator('#diagnostics-viewer')).not.toBeVisible();
  await page.context().route('**/trace/index.html', route => route.fulfill({ contentType: 'text/html', body: '<script>window.loads=0;window.postMessage=data=>{if(data.method==="load")window.loads++}</script>' }));
  await page.locator('#diagnostics-file').setInputFiles(file);
  await page.getByRole('button', { name: 'В текущей вкладке', exact: true }).click();
  const receiver = await page.locator('#diagnostics-viewer iframe').elementHandle().then(frame => frame!.contentFrame());
  expect(receiver).not.toBeNull();
  if (!receiver) throw new Error('Embedded viewer is missing');
  await receiver.waitForLoadState();
  await page.evaluate(() => {
    const viewer = document.querySelector<HTMLIFrameElement>('#diagnostics-viewer iframe')!.contentWindow;
    window.dispatchEvent(new MessageEvent('message', { origin: 'https://example.invalid', source: viewer, data: { method: 'ready' } }));
    window.dispatchEvent(new MessageEvent('message', { origin: location.origin, source: window, data: { method: 'ready' } }));
  });
  expect(await receiver.evaluate(() => (window as unknown as { loads: number }).loads)).toBe(0);
  await receiver.evaluate(() => window.parent.postMessage({ method: 'ready' }, location.origin));
  await expect.poll(() => receiver.evaluate(() => (window as unknown as { loads: number }).loads)).toBe(1);
  expect(readFileSync(file).length).toBeGreaterThan(0);
  expect(uploads).toEqual([]);
});

test('Idle views make no polling requests and reconnect after a server restart without losing selection', async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    const sockets: WebSocket[] = [];
    (window as unknown as { testSockets: WebSocket[] }).testSockets = sockets;
    window.WebSocket = class extends NativeWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) { super(url, protocols); sockets.push(this); }
    };
  });
  const reads: string[] = [];
  let starts = 0;
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && path.startsWith('/api/') && path !== '/api/updates') reads.push(path);
    if (request.method() === 'POST' && path === '/api/run') starts++;
  });
  await page.goto(`${url}/#launch`);
  const selected = page.getByRole('checkbox', { name: 'Открытие страницы входа', exact: true });
  await selected.check();
  await page.getByRole('checkbox', { name: 'headed', exact: true }).uncheck();
  await page.getByRole('spinbutton', { name: 'workers', exact: true }).fill('2');
  await expect(page.getByRole('button', { name: 'Запустить', exact: true })).toBeEnabled();
  await page.clock.install();
  await page.clock.fastForward(20_000);
  await page.getByRole('link', { name: 'Документация', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Роль', exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: 'Запуск', exact: true }).click();
  await page.getByRole('combobox', { name: 'Роль', exact: true }).selectOption('admin');
  await page.getByRole('link', { name: 'Документация', exact: true }).click();
  await expect(page.locator('.documentation-case:visible').first()).toBeVisible();
  await page.getByRole('link', { name: 'Запуск', exact: true }).click();
  expect(reads).toEqual(['/api/bootstrap']);
  let deliverOldState!: () => void;
  let oldStateRead = false;
  const delayedState = new Promise<void>(resolve => { deliverOldState = resolve; });
  await page.route('**/api/state', async route => {
    const response = await route.fetch();
    const data = await response.json();
    oldStateRead = true;
    await delayedState;
    await route.fulfill({ json: data });
  });
  await page.getByRole('link', { name: 'Отчёты', exact: true }).click();
  await page.getByRole('button', { name: 'Обновить', exact: true }).click();
  await expect.poll(() => oldStateRead).toBe(true);
  await page.getByRole('link', { name: 'Запуск', exact: true }).click();
  const port = Number(new URL(url).port);
  await new Promise<void>(accept => server.close(() => accept()));
  await expect(page.locator('#connection-notice')).toBeVisible();
  await expect(page.locator('#connection-notice')).toContainText('Нет связи');
  await expect(page.getByRole('button', { name: 'Запустить', exact: true })).toBeDisabled();
  const { createReportServer } = await import(pathToFileURL(resolve('scripts/report-server.mjs')).href);
  const restarted = createReportServer({ root });
  server = restarted;
  await restarted.ready;
  await new Promise<void>(accept => server.listen(port, '127.0.0.1', accept));
  await expect(page.locator('#connection-notice')).toHaveText('Связь восстановлена', { timeout: 15_000 });
  await expect(selected).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'headed', exact: true })).not.toBeChecked();
  await expect(page.getByRole('spinbutton', { name: 'workers', exact: true })).toHaveValue('2');
  await expect(page.getByRole('button', { name: 'Запустить', exact: true })).toBeEnabled();
  const oldResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/state');
  deliverOldState();
  await (await oldResponse).finished();
  expect(reads.filter(path => ['/api/state', '/api/runner', '/api/catalog'].includes(path))).toEqual(['/api/state']);
  const beforeLateClose = reads.length;
  await page.evaluate(() => (window as unknown as { testSockets: WebSocket[] }).testSockets[0].dispatchEvent(new CloseEvent('close')));
  await page.clock.runFor(1000);
  expect(reads.length).toBe(beforeLateClose);
  await expect(page.getByRole('button', { name: 'Запустить', exact: true })).toBeEnabled();
  await page.getByRole('link', { name: 'Отчёты', exact: true }).click();
  await page.getByRole('button', { name: 'Настройки хранения', exact: true }).click();
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/settings');
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  expect((await saved).status(), 'The delayed response must not restore the previous server token').toBe(200);
  expect(starts).toBe(0);
});
