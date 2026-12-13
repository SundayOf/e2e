import type { Locator, Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { openMenuAddForm, openMenuEditor, ensureMenuLink } from './helpers/menu';
import { ensureMnemonic, deleteMnemonic } from './helpers/mnemonic';
import { requireOwned, saveOwned } from './helpers/owned';
import { newRecoveryJournal, recoverResources } from './helpers/recovery';
import { openProject, projectName, signInAsAdmin, chooseTag, openTrendList, openTrendConfig } from './helpers/scada';
import { createReportData } from './helpers/report';
import { openViewList, viewRow } from './helpers/view';

test.use({ actionTimeout: 10_000, recoveryKinds: ['menu_item', 'mnemonic', 'device', 'tag', 'table_tags', 'table_tag', 'report', 'report_tag', 'main_trend', 'section_trend', 'trend'] });

test.beforeEach(async ({ page, browser, onCleanup }, info) => {
  onCleanup(async () => {
    try {
      if (info.status !== info.expectedStatus) {
        const path = info.outputPath('Меню перед очисткой.png');
        await page.screenshot({ path, timeout: 3000 });
        await info.attach('Меню перед очисткой', { path, contentType: 'image/png' });
      }
    } finally { await recoverResources(browser, newRecoveryJournal()); }
  });
  await signInAsAdmin(page);
  await openProject(page, projectName);
});

function item(page: Page, id: string) {
  return page.locator(`#panel_main2 #main .devices_tree_title[item_id="${id}"]`);
}

async function selectTarget(page: Page, form: Locator, name: string) {
  const picker = form.locator('#div_open_data .select_tag_tree');
  const box = await picker.boundingBox();
  if (!box) throw new Error('Выбор цели не виден');
  await picker.click({ position: { x: box.width - 6, y: box.height / 2 } });
  const dialog = page.locator('#form_select_data_nodes:visible');
  const row = dialog.locator(`.devices_tree_title[name="${name}"]`);
  await expect(row).toHaveCount(1);
  await row.click();
  await dialog.locator('#form_ok').click();
  await expect(form.locator('#object_path')).toHaveValue(name);
}

async function createItem(page: Page, name: string, parent = '', target?: string) {
  await openMenuEditor(page);
  await expect(page.locator('#panel_main2 #main .devices_tree_title').and(page.getByText(name, { exact: true })), 'Занятое имя не присваиваем').toHaveCount(0);
  const form = await openMenuAddForm(page);
  await form.locator('#name').fill(name);
  await form.locator('#type_id').selectOption(target ? '1' : '0');
  await form.locator('#parent_id').selectOption(parent);
  if (target) await selectTarget(page, form, target);
  const id = await saveOwned(page, '/save_menu_item/', 'item_id', () => form.locator('#form_ok').click());
  await expect(form).toBeHidden();
  return id;
}

async function contextMenu(page: Page, id: string) {
  await openMenuEditor(page);
  const row = item(page, id);
  await requireOwned(page, row, 'item_id');
  const parents = await row.evaluate(node => {
    const ids: string[] = [];
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      if (parent.id.startsWith('children_')) ids.unshift(parent.id.slice(9));
    }
    return ids;
  });
  for (const parent of parents) {
    const icon = page.locator(`#icon_${parent}`);
    if (await icon.evaluate(node => node.classList.contains('btn_tree_plus'))) await icon.click();
  }
  await row.click();
  await row.click({ button: 'right' });
  const context = page.locator('#menu_context.show-menu');
  await expect(context).toBeVisible();
  return context;
}

async function editItem(page: Page, id: string) {
  const context = await contextMenu(page, id);
  await context.locator('#item_menu_edit > button').click();
  const form = page.locator('#form_edit_menu_item:visible');
  await expect(form).toBeVisible();
  return form;
}

async function saveItem(page: Page, id: string, form: Locator) {
  const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_menu_item/${id}/` && r.request().method() === 'POST');
  await form.locator('#form_ok').click();
  expect((await (await saved).json()).error).toBeFalsy();
  await expect(form).toBeHidden();
}

async function moveItem(page: Page, id: string, parent: string) {
  const form = await editItem(page, id);
  await form.locator('#parent_id').selectOption(parent);
  await saveItem(page, id, form);
  const fresh = await editItem(page, id);
  await expect(fresh.locator('#parent_id')).toHaveValue(parent);
  await fresh.locator('#form_cancel').click();
  await expect(page.locator(`#children_${parent} > #tree_${id}`)).toHaveCount(1);
}

async function freshProject(page: Page) {
  await page.goto('/');
  await openProject(page, projectName);
}

async function openLink(page: Page, id: string, path: string) {
  const row = page.locator(`#user_item_id_${id}`);
  const parents = await row.evaluate(node => {
    const ids: string[] = [];
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      if (parent.id.startsWith('user_node_item_id_')) ids.unshift(parent.id.slice(18));
    }
    return ids;
  });
  for (const parent of parents) {
    if (!await page.locator(`#user_node_item_id_${parent}`).isVisible()) await page.locator(`#user_title_item_id_${parent}`).click();
  }
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === path);
  await row.click();
  const response = await loaded;
  await response.finished();
  return response;
}

test('Вложенные пункты, перенос и удаление папки меню', { tag: ['@menu', '@base', '@case-0164'] }, async ({ page }) => {
  const folder = await createItem(page, 'Папка');
  const other = await createItem(page, 'Папка 2');
  const child = await createItem(page, 'Папка 3', folder);
  const scheme = await ensureMnemonic(page, 'Схема');
  const schemeId = (await scheme.getAttribute('rec_id'))!;
  const link = await createItem(page, 'Ссылка', child, 'Схема');
  const control = await createItem(page, 'Ссылка 2', other, 'Схема');
  await openMenuEditor(page);
  await expect(page.locator(`#children_${folder} > #tree_${child} > #children_${child} > #tree_${link}`)).toHaveCount(1);
  await freshProject(page);
  await expect(page.locator(`#user_node_item_id_${folder} > #user_item_id_${child} #user_item_id_${link}`)).toHaveCount(1);
  await test.step('Перенести папку с дочерней ссылкой и изменить раздел ссылки', async () => {
    await moveItem(page, child, other);
    await freshProject(page);
    await expect(page.locator(`#user_node_item_id_${other} > #user_item_id_${child} #user_item_id_${link}`)).toHaveCount(1);
    expect((await openLink(page, link, `/open_mnemonic/${schemeId}/`)).ok()).toBe(true);
    await expect(page.locator('#main > svg#my_svg')).toBeVisible();
    await moveItem(page, link, folder);
    await freshProject(page);
    await expect(page.locator(`#user_node_item_id_${folder} > #user_item_id_${link}`)).toHaveCount(1);
    expect((await openLink(page, link, `/open_mnemonic/${schemeId}/`)).ok()).toBe(true);
    await expect(page.locator('#main > svg#my_svg')).toBeVisible();
  });
  await test.step('Удалить собственную папку с детьми и сохранить цель', async () => {
    const context = await contextMenu(page, folder);
    const before = await page.locator('#panel_main2 #main .devices_tree_title[item_id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('item_id')!));
    const children = await page.locator(`#children_${folder} .devices_tree_title[item_id]`).evaluateAll(nodes => nodes.map(node => node.getAttribute('item_id')));
    expect(children).toEqual([link]);
    await context.locator('#item_delete_menu > button').click();
    const confirm = page.locator('#my_confirm:visible');
    await expect(confirm).toContainText('Удалить пункт(ы) меню?');
    const deleted = page.waitForResponse(r => new URL(r.url()).pathname === '/delete_menu_item/' && r.request().method() === 'POST');
    await confirm.locator('#btn_ok_confirm').click();
    expect((await (await deleted).json()).error).toBeFalsy();
    await openMenuEditor(page);
    expect(await page.locator('#panel_main2 #main .devices_tree_title[item_id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('item_id')!).sort())).toEqual(before.filter(id => id !== folder && id !== link).sort());
    for (const id of [folder, link]) await expect(item(page, id)).toHaveCount(0);
    for (const id of [other, child, control]) await expect(item(page, id)).toHaveCount(1);
    await page.locator('#panel_right [title="Мнемосхемы"]').click();
    await expect(page.locator(`#table_option tr[rec_id="${schemeId}"]`)).toContainText('Схема');
    await freshProject(page);
    expect((await openLink(page, control, `/open_mnemonic/${schemeId}/`)).ok()).toBe(true);
    await expect(page.locator('#main > svg#my_svg')).toBeVisible();
    for (const id of [folder, link]) await expect(page.locator(`#user_item_id_${id}`)).toHaveCount(0);
  });
});

test('Порядок пунктов в редакторе и меню оператора', { tag: ['@menu', '@base', '@case-0165'] }, async ({ page }) => {
  const folder = await createItem(page, 'Папка');
  const a = await createItem(page, 'Папка 2', folder);
  const b = await createItem(page, 'Папка 3', folder);
  const c = await createItem(page, 'Папка 4', folder);
  const check = async (ids: string[]) => {
    await openMenuEditor(page);
    expect(await page.locator(`#children_${folder} > [id^="tree_"] > .devices_tree_title[item_id]`).evaluateAll(nodes => nodes.map(node => node.getAttribute('item_id')))).toEqual(ids);
    await freshProject(page);
    await expect(page.locator(`#user_item_id_${folder}`)).toBeAttached();
    expect(await page.locator(`#user_node_item_id_${folder} > [id^="user_item_id_"]`).evaluateAll(nodes => nodes.map(node => node.id.replace('user_item_id_', '')))).toEqual(ids);
  };
  await check([a, b, c]);
  for (const [id, command, ids] of [[c, 'up', [a, c, b]], [a, 'down', [c, a, b]], [b, 'home', [b, c, a]], [b, 'end', [c, a, b]]] as const) {
    await test.step(({ up: 'Поднять', down: 'Опустить', home: 'Переместить в начало', end: 'Переместить в конец' })[command], async () => {
      const context = await contextMenu(page, id);
      const sorted = page.waitForResponse(r => new URL(r.url()).pathname === `/sort_menu/${id}/` && new URL(r.url()).searchParams.get('type') === command);
      await context.locator(`#item_${command}_menu > button`).click();
      expect((await sorted).ok()).toBe(true);
      await check([...ids]);
    });
  }
});

test('Смена типа цели ссылки и удаление целевой схемы', { tag: ['@menu', '@base', '@case-0166'] }, async ({ page }, info) => {
  test.setTimeout(150_000);
  // Очистку всех созданных объектов выполняет общий журнал этого файла.
  const report = await createReportData(page, () => {}, info);
  const scheme = await ensureMnemonic(page, 'Схема');
  const schemeId = (await scheme.getAttribute('rec_id'))!;
  await openTrendList(page);
  await expect(viewRow(page, 'Тренд')).toHaveCount(0);
  await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click();
  await page.locator('#form_edit_main_trend:visible #name').fill('Тренд');
  const trendId = await saveOwned(page, '/save_main_trend/', 'main_trend_id', () => page.locator('#form_edit_main_trend:visible #form_ok').click());
  await openTrendConfig(page, 'Тренд');
  await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить секцию' }).click();
  await page.locator('#form_edit_section_trend:visible #name').fill('Секция');
  await page.locator('#form_edit_section_trend:visible #form_ok').click();
  const section = page.locator('#panel_main2 [id^="table_section_id_"]');
  await expect(section).toHaveCount(1);
  await section.locator('th .btn_add[onclick*="os.trends.edit"]').click();
  const trendForm = page.locator('#form_edit_trend:visible');
  await chooseTag(page, trendForm.locator('.select_tag_tree'), 'Устройство', 'Тег');
  await trendForm.locator('#title').fill('Тег');
  const seriesSaved = page.waitForResponse(r => new URL(r.url()).pathname === '/save_trend//' && r.request().method() === 'POST');
  await trendForm.locator('#form_ok').click();
  const seriesId = (await (await seriesSaved).json()).trend_id;
  expect(seriesId).toBeTruthy();
  await openViewList(page, 'Таблицы тегов');
  await expect(viewRow(page, 'Таблица')).toHaveCount(0);
  await page.locator('#header_main .btn_add[onclick="os.tags.table.edit(\'-\')"]').click();
  const tableForm = page.locator('#form_edit_table_tags:visible');
  await tableForm.locator('#name').fill('Таблица');
  const tableId = await saveOwned(page, '/save_table_tags/', 'table_id', () => tableForm.locator('#form_ok').click());
  const tableLoaded = page.waitForResponse(r => new URL(r.url()).pathname === `/list_table_tag/${tableId}/` && r.ok());
  await page.locator(`#table_option tr[rec_id="${tableId}"] td.tag2`).click();
  await (await tableLoaded).finished();
  await page.locator('#header_main .btn_add[onclick="os.tags.table.tags.edit(\'\')"]').click();
  const tagForm = page.locator('#form_edit_table_tag:visible');
  await tagForm.locator('#name_table_tag').fill('Тег');
  await chooseTag(page, tagForm.locator('.select_tag_tree'), 'Устройство', 'Тег');
  await tagForm.locator('#form_ok').click();
  const targets = [
    { name: 'Схема', id: schemeId, path: `/open_mnemonic/${schemeId}/`, marker: '#main > svg#my_svg' },
    { name: 'Тренд', id: trendId, path: `/open_main_trend/${trendId}/`, marker: '#main_canvas' },
    { name: 'Таблица', id: tableId, path: `/open_table_tags/${tableId}/`, marker: '#table_option.table_tags' },
    { name: 'Отчёт', id: report.id, path: `/create_report/${report.id}/`, marker: '#panel_main2 table' },
  ];
  for (const target of targets) await test.step(`Открыть через одну ссылку: ${target.name}`, async () => {
    const form = await editItem(page, report.menuId);
    await selectTarget(page, form, target.name);
    await saveItem(page, report.menuId, form);
    const fresh = await editItem(page, report.menuId);
    await expect(fresh.locator('#open_object_id')).toHaveValue(target.id);
    await expect(fresh.locator('#object_path')).toHaveValue(target.name);
    await fresh.locator('#form_cancel').click();
    await freshProject(page);
    const seriesLoaded = target.name === 'Тренд' ? page.waitForResponse(r => new URL(r.url()).pathname === `/get_data_main_trend/${trendId}/` && r.request().method() === 'GET') : undefined;
    const response = await openLink(page, report.menuId, target.path);
    expect(response.ok()).toBe(true);
    await expect(page.locator(target.marker).first()).toBeVisible();
    for (const old of targets.filter(other => other.name !== target.name && other.name !== 'Отчёт')) await expect(page.locator(old.marker)).toHaveCount(0);
    if (target.name === 'Таблица') await expect(page.locator(`#table_option span#v_${report.tags[0].id}`)).toHaveText('0');
    if (seriesLoaded) {
      const data = await (await seriesLoaded).json();
      expect(data.main_trend_id).toBe(trendId);
      expect(data.sections).toHaveLength(1);
      expect(data.sections[0].trends).toHaveLength(1);
      expect(String(data.sections[0].trends[0].id)).toBe(String(seriesId));
      await expect(page.locator('#vis_legend .title_it')).toHaveText('Тег');
    }
    if (target.name === 'Отчёт') {
      await expect(page.locator('#header_main')).toContainText('Отчёт');
      await expect(page.locator(`#data_report #table_archive_tag${report.tags[0].rowId}`)).toContainText('0м');
    }
  });
  await test.step('Удалить цель и сохранить контрольный пункт', async () => {
    let controlId = '';
    await ensureMenuLink(page, 'Ссылка 2', 'Таблица', id => { controlId = id; });
    const form = await editItem(page, report.menuId);
    await selectTarget(page, form, 'Схема');
    await saveItem(page, report.menuId, form);
    await page.locator('#panel_right [title="Мнемосхемы"]').click();
    await deleteMnemonic(page, 'Схема');
    const replacement = await ensureMnemonic(page, 'Схема');
    const replacementId = (await replacement.getAttribute('rec_id'))!;
    expect(replacementId).not.toBe(schemeId);
    await freshProject(page);
    // Help не задаёт точный текст для ссылки на удалённую цель.
    await expect(page.locator(`#user_item_id_${controlId}`)).toBeVisible();
    const link = page.locator(`#user_item_id_${report.menuId}`);
    const removed = await link.count() === 0;
    let status: number | undefined;
    if (!removed) {
      const response = await openLink(page, report.menuId, `/open_mnemonic/${schemeId}/`);
      status = response.status();
      expect([200, 403, 404]).toContain(response.status());
      await expect(page.locator('#main > svg#my_svg')).toHaveCount(0);
    }
    await info.attach('Ссылка после удаления цели', { body: JSON.stringify({ menuId: report.menuId, schemeId, replacementId, removed, status }), contentType: 'application/json' });
    expect((await openLink(page, controlId, `/open_table_tags/${tableId}/`)).ok()).toBe(true);
    await expect(page.locator(`#table_option span#v_${report.tags[0].id}`)).toHaveText('0');
    const reportLink = await createItem(page, 'Ссылка 3', '', 'Отчёт');
    expect((await openLink(page, reportLink, `/create_report/${report.id}/`)).ok()).toBe(true);
    await expect(page.locator(`#data_report #table_archive_tag${report.tags[0].rowId}`)).toContainText('0м');
  });
});
