import type { Browser, Page, TestInfo } from '@playwright/test';
import { expect, test } from './helpers/test';
import { saveOwned } from './helpers/owned';
import { setObjectAccess } from './helpers/access';
import { ensureMenuLink } from './helpers/menu';
import { ensureMnemonic } from './helpers/mnemonic';
import { setPermissionRights } from './helpers/permissions';
import { bootstrapData } from './helpers/bootstrap-data';
import { addLinkerObject, openViewList, viewRow } from './helpers/view';
import { newRecoveryJournal, recoverResources } from './helpers/recovery';
import { chooseTag, closeMessage, ensureAlarmThreshold, ensureTagAlarm, ensureVirtualDevice, ensureVirtualTag, openDeviceTags, openDeviceTree, openProject, openTagAlarms, openTrendList, projectName, setTagValue, signIn, signInAsAdmin, waitForIdle } from './helpers/scada';

test.use({ actionTimeout: 10_000, recoveryKinds: ['linker', 'table_tags', 'table_tag', 'report', 'report_tag', 'device', 'tag', 'menu_item', 'mnemonic', 'main_trend', 'camera', 'map', 'alarm'] });
const tags = ['@base', '@layout', '@mixed', '@permissions'];
type Cleanup = (action: () => Promise<void>) => void;

async function prepare(page: Page, browser: Browser, onCleanup: Cleanup, info: TestInfo) {
  // Тот же журнал удаляет подтверждённые ID в порядке зависимостей и перечитывает списки.
  onCleanup(() => recoverResources(browser, newRecoveryJournal()));
  onCleanup(async () => {
    if (info.status !== info.expectedStatus) await page.screenshot({ path: info.outputPath('Панель перед очисткой.png') }).catch(() => {});
    for (const own of page.context().pages()) if (own !== page) await own.close();
  });
  await signInAsAdmin(page);
  await openProject(page, projectName);
}

async function openReports(page: Page) {
  await waitForIdle(page);
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/edit_reports/' && r.ok());
  await page.locator('#panel_right [title="Отчеты"]').click();
  await (await loaded).finished();
  await waitForIdle(page);
}

async function createSource(page: Page) {
  const device = 'Источник данных панели';
  const tag = 'Уровень воды';
  await openDeviceTree(page);
  const row = await ensureVirtualDevice(page, device);
  const deviceId = (await row.getAttribute('node_id'))!;
  await openDeviceTags(page, device);
  const tagRow = await ensureVirtualTag(page, { id: 1, name: tag, type: 'Float', trend: 1 });
  const tagId = (await tagRow.getAttribute('rec_id'))!;
  await expect(tagRow.locator('td[id^="v"]')).toHaveText('0');
  await setTagValue(page, tag, 23);
  return { device, deviceId, tag, tagId };
}

async function createPanel(page: Page, name: string, configure: (editor: Page) => Promise<void>) {
  await openViewList(page, 'Компоновщики');
  await expect(viewRow(page, name), 'Занятую панель не изменяем').toHaveCount(0);
  await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click();
  const form = page.locator('#form_edit_linker:visible');
  await form.locator('#name').fill(name);
  const id = await saveOwned(page, '/save_linker/', 'linker_id', () => form.locator('#form_ok').click());
  const initial = page.context().waitForEvent('response', { predicate: r => new URL(r.url()).pathname === `/load_linker_html/${id}/` });
  const popup = page.waitForEvent('popup');
  await page.locator(`#table_option tr[rec_id="${id}"] td.mnemonic_editor`).click();
  const editor = await popup;
  await expect(editor.locator('.ace_editor')).toBeVisible();
  expect((await initial).ok()).toBe(true);
  await (await initial).finished();
  await configure(editor);
  const source = await editor.locator('.ace_editor').evaluate(node =>
    (node as HTMLElement & { env: { editor: { getValue(): string } } }).env.editor.getValue());
  const saved = editor.waitForResponse(r => new URL(r.url()).pathname === `/save_editor_linker/${id}/` && r.request().method() === 'POST');
  await editor.locator('#panel_top [title="Сохранить"]').click();
  expect((await saved).ok()).toBe(true);
  const loaded = editor.waitForResponse(r => new URL(r.url()).pathname === `/load_linker_html/${id}/` && r.ok());
  await editor.reload();
  expect(await (await loaded).text()).toBe(source);
  await editor.close();
  return { id, name, source };
}

async function openPanel(page: Page, panel: { id: string }) {
  await openViewList(page, 'Компоновщики');
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/open_linker/${panel.id}/` && r.ok());
  await page.locator(`#table_option tr[rec_id="${panel.id}"] td.linker`).click();
  await (await loaded).finished();
  return page.frameLocator('#panel_main2 iframe#main');
}

async function createDataObject(page: Page, kind: 'table' | 'report') {
  const source = await createSource(page);
  const name = kind === 'table' ? 'Показания резервуара' : 'Отчёт по резервуару';
  if (kind === 'table') await openViewList(page, 'Таблицы тегов');
  else await openReports(page);
  await expect(viewRow(page, name)).toHaveCount(0);
  await page.locator(kind === 'table' ? '#header_main .btn_add[onclick="os.tags.table.edit(\'-\')"]' : '#header_main .btn_add').first().click();
  const form = page.locator(kind === 'table' ? '#form_edit_table_tags:visible' : '#form_edit_report:visible');
  await form.locator('#name').fill(name);
  if (kind === 'report') {
    if (!await form.locator('#is_default_param').isChecked()) await form.locator('#is_default_param').locator('..').locator('span').click();
    await form.locator('#default_type_out').selectOption('1');
    await form.locator('#default_last_period').selectOption({ label: '1 мин' });
  }
  const id = await saveOwned(page, kind === 'table' ? '/save_table_tags/' : '/save_report/', kind === 'table' ? 'table_id' : 'report_id', () => form.locator('#form_ok').click());
  const tagList = kind === 'report' ? page.waitForResponse(r => new URL(r.url()).pathname === `/edit_report_tags/${id}/` && r.ok()) : undefined;
  await viewRow(page, name).locator('td.tag2').click();
  if (tagList) await (await tagList).finished();
  await waitForIdle(page);
  await page.locator(kind === 'table' ? '#header_main .btn_add[onclick="os.tags.table.tags.edit(\'\')"]' : '#header_main .btn_add').first().click();
  const tagForm = page.locator(kind === 'table' ? '#form_edit_table_tag:visible' : '#form_edit_report_tag:visible');
  await chooseTag(page, tagForm.locator('.select_tag_tree'), source.device, source.tag);
  await tagForm.locator(kind === 'table' ? '#name_table_tag' : '#name_report_tag').fill(source.tag);
  const added = page.waitForResponse(r => new URL(r.url()).pathname.startsWith(kind === 'table' ? '/save_table_tag/' : '/save_report_tag/') && r.request().method() === 'POST');
  await tagForm.locator('#form_ok').click();
  expect((await added).ok()).toBe(true);
  await expect(tagForm).toBeHidden();
  return { ...source, name, id };
}

for (const [kind, caseId] of [['table', '0141'], ['report', '0142']] as const) {
  test(kind === 'table' ? 'Таблица тегов в компоновщике получает новые значения' : 'Экранный отчёт открывается в компоновщике', {
    tag: [...tags, '@lay04', `@case-${caseId}`],
  }, async ({ page, browser, onCleanup }, info) => {
    test.setTimeout(120_000);
    await prepare(page, browser, onCleanup, info);
    const source = await createDataObject(page, kind);
    const { name, id } = source;
    const panel = await createPanel(page, 'Панель показаний резервуара', editor => addLinkerObject(editor, kind === 'table' ? 'таблицу тегов' : 'отчет', name));
    expect(panel.source).toContain(`${kind === 'table' ? 'table-tags' : 'report'}-path="${name}"`);
    const nested = page.waitForResponse(r => new URL(r.url()).pathname === `/open_linker_${kind === 'table' ? 'table_tags' : 'report'}/${id}/`);
    const layout = await openPanel(page, panel);
    const response = await nested;
    expect(response.ok()).toBe(true);
    const content = layout.frameLocator(`[${kind === 'table' ? 'table-tags' : 'report'}-id="${id}"] iframe`);
    await expect(content.locator('body')).toContainText(source.tag);
    if (kind === 'table') {
      const cell = content.locator('#table_option.table_tags tr').filter({ hasText: source.tag }).locator('span[id^="v_"]');
      await expect(cell).toHaveText('23');
      const writer = await page.context().newPage();
      await writer.goto('/');
      await openProject(writer, projectName);
      await openDeviceTree(writer);
      await openDeviceTags(writer, source.device);
      await setTagValue(writer, source.tag, 37);
      await expect(cell).toHaveText('37');
      await writer.close();
    } else {
      await expect(content.locator('table').first()).toBeVisible();
      await expect(content.getByRole('cell', { name: '23', exact: true }).first()).toBeVisible();
    }
    await closeMessage(page);
  });
}

test('События фильтруются по своему тегу, авария видна в компоновщике', {
  tag: [...tags, '@lay04', '@case-0143'],
}, async ({ page, browser, onCleanup }, info) => {
  test.setTimeout(150_000);
  await prepare(page, browser, onCleanup, info);
  const source = await createSource(page);
  const control = await ensureVirtualTag(page, { id: 2, name: 'Давление', type: 'Float' });
  const controlId = (await control.getAttribute('rec_id'))!;
  for (const id of [source.tagId, controlId]) {
    await page.locator(`#table_option tr[rec_id="${id}"] td.edit`).click();
    const form = page.locator('#form_edit_tag:visible');
    if (!await form.locator('#edit_to_event').isChecked()) await form.locator('#edit_to_event').locator('..').locator('span').click();
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_tag/${id}/` && r.request().method() === 'POST');
    await form.locator('#form_ok').click();
    expect((await saved).ok()).toBe(true);
    await expect(form).toBeHidden();
    await page.locator(`#table_option tr[rec_id="${id}"] td.edit`).click();
    await expect(page.locator('#form_edit_tag:visible #edit_to_event')).toBeChecked();
    await page.locator('#form_edit_tag:visible #form_cancel').click();
  }
  await setTagValue(page, 'Давление', 11);
  await setTagValue(page, source.tag, 24);
  const alarmName = 'Повышение уровня в панели';
  await openDeviceTree(page);
  await expect(page.locator('.devices_tree_title').and(page.getByText(alarmName, { exact: true }))).toHaveCount(0);
  await openDeviceTags(page, source.device);
  await openTagAlarms(page, source.tag);
  await ensureTagAlarm(page, alarmName);
  await ensureAlarmThreshold(page, alarmName, 'more', '100');
  await page.locator('#form_edit_alarms_from_tag #form_cancel').click();
  const panel = await createPanel(page, 'События и аварии резервуара', async editor => {
    await editor.locator('#panel_top [title="Добавить события"]').click();
    const form = editor.locator('#form_edit_events:visible');
    await form.locator('#event_type').selectOption('5');
    await form.locator('#event_tag').fill(`${source.device}//${source.tag}`);
    await form.locator('#form_ok').click();
    await editor.locator('#panel_top [title="Добавить аварии"]').click();
    await editor.locator('#form_edit_alarms:visible #form_ok').click();
  });
  expect(panel.source).toContain('event-type="5"');
  expect(panel.source).toContain(`event-tag-path="${source.device}//${source.tag}"`);
  expect(panel.source).toContain('data-alarms');
  const layout = await openPanel(page, panel);
  const events = layout.frameLocator('[data-events] iframe');
  const alarms = layout.frameLocator('[data-alarms] iframe');
  await expect(events.locator('#table_events')).toBeVisible();
  await expect(alarms.locator('#table_alarms')).toHaveCount(1);
  const writer = await page.context().newPage();
  await writer.goto('/');
  await openProject(writer, projectName);
  await openDeviceTree(writer);
  await openDeviceTags(writer, source.device);
  await setTagValue(writer, source.tag, 120);
  await expect(alarms.locator('tr[stamp]').filter({ hasText: alarmName })).toBeVisible();
  // Свежий показ читает историю; таблица событий может не обновляться в реальном времени.
  const eventFrame = page.frames().find(frame => /open_linker_events/.test(frame.url()));
  expect(eventFrame).toBeDefined();
  await eventFrame!.goto(eventFrame!.url());
  await expect(events.locator(`tr[tag_id="${source.tagId}"][event_id]`).first()).toBeVisible();
  await expect(events.locator(`tr[tag_id="${controlId}"][event_id]`)).toHaveCount(0);
  await expect(events.locator('tr[event_id] td.ev_alert')).toHaveCount(0);
  await setTagValue(writer, source.tag, 24);
  await writer.close();
});

const objects = {
  mnemonic: { title: 'Мнемосхемы', insert: 'мнемосхему', attribute: 'mnemonic', route: 'mnemonic', marker: 'svg#my_svg' },
  main_trend: { title: 'Тренды', insert: 'тренд', attribute: 'trend', route: 'trend', marker: '#main_canvas' },
  table_tags: { title: 'Таблицы тегов', insert: 'таблицу тегов', attribute: 'table-tags', route: 'table_tags', marker: '#table_option.table_tags' },
  report: { title: 'Отчеты', insert: 'отчет', attribute: 'report', route: 'report', marker: 'table' },
  camera: { title: 'Камеры IP', insert: 'камеру', attribute: 'camera', route: 'camera', marker: 'canvas, video' },
  map: { title: 'Карты', insert: 'карту', attribute: 'map', route: 'map', marker: '.ol-viewport canvas' },
} as const;
type ObjectKind = keyof typeof objects;

async function openObjects(page: Page, kind: ObjectKind) {
  if (kind === 'report') return openReports(page);
  if (kind === 'main_trend') return openTrendList(page);
  if (kind === 'mnemonic') {
    await waitForIdle(page);
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/edit_mnemonics/' && r.ok());
    await page.locator('#panel_right [title="Мнемосхемы"]').click();
    await (await loaded).finished();
    return waitForIdle(page);
  }
  await openViewList(page, objects[kind].title, kind === 'camera' ? 'Камеры' : objects[kind].title);
}

async function createObject(page: Page, kind: ObjectKind) {
  if (kind === 'report' || kind === 'table_tags') return createDataObject(page, kind === 'report' ? 'report' : 'table');
  const name = kind === 'mnemonic' ? 'Схема состояния панели' : kind === 'main_trend' ? 'График состояния панели' : kind === 'camera' ? 'Камера резервуара' : 'Карта резервуара';
  if (kind === 'mnemonic') {
    const row = await ensureMnemonic(page, name);
    return { name, id: (await row.getAttribute('rec_id'))! };
  }
  await openObjects(page, kind);
  await expect(viewRow(page, name)).toHaveCount(0);
  await page.locator('#header_main .btn_add').first().click();
  const form = page.locator(`#form_edit_${kind}:visible`);
  await form.locator('#name').fill(name);
  if (kind === 'map') {
    await form.locator('#lat').fill('55.75');
    await form.locator('#lon').fill('37.62');
    await form.locator('#scale').fill('12');
  } else if (kind === 'camera') {
    await form.locator('#url').fill('rtsp://127.0.0.1:8554/panel');
    if (await form.locator('#enabled').isChecked()) await form.locator('#enabled').locator('..').locator('span').click();
    await expect(form.locator('#enabled')).not.toBeChecked();
  }
  const id = await saveOwned(page, `/save_${kind}/`, `${kind}_id`, () => form.locator('#form_ok').click());
  return { name, id };
}

for (const [index, kind] of (Object.keys(objects) as ObjectKind[]).entries()) {
  test(`Доступ к ${ { mnemonic: 'схеме', main_trend: 'тренду', table_tags: 'таблице тегов', report: 'отчёту', camera: 'камере', map: 'карте' }[kind]} в компоновщике`, {
    tag: [...tags, '@access', '@lay08', ...(kind === 'camera' || kind === 'map' ? ['@lay05'] : []), `@case-${String(144 + index).padStart(4, '0')}`],
  }, async ({ page, browser, permissionData, onCleanup }, info) => {
    test.setTimeout(150_000);
    if (!permissionData) throw new Error('Не создан временный пользователь');
    await prepare(page, browser, onCleanup, info);
    const source = await createObject(page, kind);
    const definition = objects[kind];
    const panel = await createPanel(page, 'Панель доступа к источнику', editor => addLinkerObject(editor, definition.insert, source.name));
    expect(panel.source).toContain(`${definition.attribute}-path="${source.name}"`);
    await setObjectAccess(page, viewRow(page, panel.name), 'linker', 'user', true);
    await ensureMenuLink(page, panel.name);
    await setObjectAccess(page, page.locator('#main .devices_tree_title').and(page.getByText(panel.name, { exact: true })), 'menu', 'user', true);
    await setPermissionRights(page, permissionData, 'group', []);
    const context = await browser.newContext({ baseURL: bootstrapData.baseURL, ignoreHTTPSErrors: true });
    onCleanup(() => context.close());
    let tiles = 0;
    if (kind === 'map') await context.route(url => /(^|\.)tile\.openstreetmap\.org$/.test(url.hostname), async route => {
      tiles++;
      await route.fulfill({ contentType: 'image/svg+xml', headers: { 'Access-Control-Allow-Origin': '*' },
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="rgb(225,235,245)"/></svg>' });
    });
    const operator = await context.newPage();
    await signIn(operator, permissionData);
    await openProject(operator, projectName);
    if (kind === 'camera') {
      await openObjects(page, kind);
      await setObjectAccess(page, viewRow(page, source.name), kind, 'user', true);
      await operator.locator('#menu_main').getByText(panel.name, { exact: true }).click();
      await expect(operator.frameLocator('#panel_main2 iframe#main').frameLocator(`[camera-id="${source.id}"] iframe`).getByText('Камера отключена!', { exact: true })).toBeVisible();
      await openObjects(page, kind);
      await viewRow(page, source.name).locator('td.edit').click();
      const form = page.locator('#form_edit_camera:visible');
      await form.locator('#enabled').locator('..').locator('span').click();
      await expect(form.locator('#enabled')).toBeChecked();
      const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_camera/${source.id}/` && r.request().method() === 'POST');
      await form.locator('#form_ok').click();
      expect((await saved).ok()).toBe(true);
      await expect(form).toBeHidden();
    }
    for (const [personal, group] of [[true, false], [false, false], [false, true], [false, false]]) {
      await test.step(`Доступ пользователя ${personal ? 'включён' : 'выключен'}, группы ${group ? 'включён' : 'выключен'}`, async () => {
        await openObjects(page, kind);
        await setObjectAccess(page, viewRow(page, source.name), kind, 'user', personal);
        await setObjectAccess(page, viewRow(page, source.name), kind, 'group', group);
        const nested = operator.waitForResponse(r => new URL(r.url()).pathname === `/open_linker_${definition.route}/${source.id}/`);
        await operator.locator('#menu_main').getByText(panel.name, { exact: true }).click();
        const response = await nested;
        const allowed = personal || group;
        const layout = operator.frameLocator('#panel_main2 iframe#main');
        const frame = layout.frameLocator(`[${definition.attribute}-id="${source.id}"] iframe`);
        if (allowed) {
          expect(response.ok()).toBe(true);
          await expect(frame.locator(definition.marker).first()).toBeVisible();
          if (kind === 'report') await expect(frame.getByRole('cell', { name: '23', exact: true }).first()).toBeVisible();
          if (kind === 'map') {
            await expect.poll(() => tiles).toBeGreaterThan(0);
            await expect.poll(() => frame.locator('.ol-layer canvas').first().evaluate(node => {
              const canvas = node as HTMLCanvasElement;
              return Array.from(canvas.getContext('2d')!.getImageData(32, 32, 1, 1).data).slice(0, 3);
            })).toEqual([225, 235, 245]);
          }
        } else {
          if (response.status() === 200) await expect.soft(frame.getByText(/Нет прав/).first()).toBeVisible();
          const denied = [403, 404].includes(response.status()) || response.status() === 200 && await frame.getByText(/Нет прав/).first().isVisible();
          if (!denied || await frame.locator(definition.marker).count()) await operator.screenshot({ path: info.outputPath(`Доступ без разрешения-${kind}-${Date.now()}.png`) });
          expect.soft(denied, 'Компоновщик не обходит права вложенного источника').toBe(true);
          await expect.soft(frame.locator(definition.marker)).toHaveCount(0);
        }
        await info.attach('Доступ вложенного источника', { body: JSON.stringify({ kind, personal, group, status: response.status() }), contentType: 'application/json' });
      });
    }
  });
}
