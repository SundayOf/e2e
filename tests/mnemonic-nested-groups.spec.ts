import type { Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { deleteMnemonic, ensureMnemonic, openMnemonicEditor, saveMnemonicEditor } from './helpers/mnemonic';
import { addMnemonicElement } from './helpers/mnemonic-scene';
import { deleteMenuLink, ensureMenuLink } from './helpers/menu';
import { openProject, projectName, signIn, waitForIdle } from './helpers/scada';

test.use({ actionTimeout: 10_000, recoveryKinds: ['mnemonic', 'menu_item'] });

test('Вложенные группы сохраняют изменения детей и общих свойств', { tag: ['@mnemonic', '@base', '@case-0193'] }, async ({ page, onCleanup }, info) => {
  test.setTimeout(300_000);
  const name = 'Схема';
  let id = '', menuId = '', baseId = '', innerId = '', outerId = '';
  let editor: Page | undefined;
  const ids: string[] = [];
  const openList = async () => {
    const loaded = page.waitForResponse(r => r.ok() && new URL(r.url()).pathname === '/edit_mnemonics/');
    await page.locator('#panel_right [title="Мнемосхемы"]').click(); await (await loaded).finished();
  };
  onCleanup(async () => {
    if (editor && !editor.isClosed()) {
      if (info.status !== info.expectedStatus) {
        const path = info.outputPath('Вложенные группы перед очисткой.png');
        await editor.screenshot({ path, timeout: 2000 }).then(() => info.attach('Вложенные группы перед очисткой', { path, contentType: 'image/png' })).catch(() => {});
      }
      await editor.close();
    }
    if (!id && !menuId) return;
    await page.goto('/'); await openProject(page, projectName);
    if (menuId) await deleteMenuLink(page, page.locator(`#panel_main2 #main .devices_tree_title[item_id="${menuId}"]`));
    if (id) {
      await openList(); const row = page.locator(`#table_option tr[rec_id="${id}"]`);
      if (await row.count()) { await expect(row.getByRole('cell', { name, exact: true })).toBeVisible(); await deleteMnemonic(page, name); }
      await openList(); await expect(row).toHaveCount(0);
    }
  });
  await signIn(page); await openProject(page, projectName);
  await ensureMnemonic(page, name, created => { id = created; }); editor = await openMnemonicEditor(page, name);
  const element = (target: Page, root: string, elementId: string) => target.locator(`${root} [id="${elementId}"]`);
  const selectedId = () => editor!.locator('#table_option tr').filter({ has: editor!.getByText('Идентификатор', { exact: true }) }).locator('td').nth(1);
  const property = async (number: number, value: string) => {
    const input = editor!.locator(`#table_option input[num_elem="${number}"]`);
    await input.fill(value); await input.press('End'); await input.press('Tab'); await waitForIdle(editor!);
  };
  const treeSelect = async (elementId: string) => {
    await editor!.locator('label[for="tree_elements_box_tab"]').click();
    await editor!.locator(`#div_tree_elements_box #tree_${elementId} > span`).click();
    await editor!.locator('label[for="element_box_tab"]').click(); await expect(selectedId()).toHaveText(elementId);
  };
  const clickFigure = async (index: number, control = false) => {
    const box = await element(editor!, '#my_svg', ids[index]).boundingBox(); expect(box).not.toBeNull();
    if (control) await editor!.keyboard.down('Control');
    try { await editor!.mouse.click(box!.x + box!.width * 0.65, box!.y + box!.height * 0.65); }
    finally { if (control) await editor!.keyboard.up('Control'); }
    await editor!.locator('label[for="element_box_tab"]').click();
  };
  const groupCommand = async (command: 'menu_create_group' | 'menu_free_group') => {
    const box = await element(editor!, '#my_svg', ids[0]).boundingBox(); expect(box).not.toBeNull();
    await editor!.mouse.click(box!.x + box!.width * 0.25, box!.y + box!.height * 0.25, { button: 'right' });
    const menu = editor!.locator('#menu_svg:visible'); await expect(menu).toBeVisible(); await menu.locator('#menu_group').hover();
    await menu.locator(`#${command} > button`).click();
  };
  const parent = (target: Page, root: string, elementId: string) => element(target, root, elementId).evaluate(node => node.parentElement!.id);
  const position = (target: Page, root: string, elementId: string) => element(target, root, elementId).evaluate((node, stop) => {
    const box = (node as SVGGraphicsElement).getBBox(); let matrix = new DOMMatrix();
    // shortcut: только переносы и размеры; для вложенных поворотов нужна проверка всех углов фигуры.
    for (let current: Element | null = node; current instanceof SVGGraphicsElement && current.id !== stop; current = current.parentElement) {
      let local = new DOMMatrix();
      for (let index = 0; index < current.transform.baseVal.numberOfItems; index++) local = local.multiply(current.transform.baseVal.getItem(index).matrix);
      matrix = local.multiply(matrix);
    }
    const first = new DOMPoint(box.x, box.y).matrixTransform(matrix), last = new DOMPoint(box.x + box.width, box.y + box.height).matrixTransform(matrix);
    return { x: first.x, y: first.y, width: last.x - first.x, height: last.y - first.y };
  }, baseId);
  const locations = [{ x: 100, y: 100 }, { x: 250, y: 160 }, { x: 430, y: 120 }, { x: 720, y: 120 }];
  const expected = locations.map(point => ({ ...point, width: 80, height: 50, opacity: 1 }));
  await test.step('Создать две вложенные группы и контрольную фигуру', async () => {
    for (const [index, point] of locations.entries()) {
      const elementId = await addMnemonicElement(editor!, 'rect'); ids.push(elementId);
      if (!baseId) baseId = await parent(editor!, '#my_svg', elementId);
      await property(1, ['Первый', 'Второй', 'Третий', 'Контроль'][index]);
      for (const [number, value] of [[3, point.x], [4, point.y], [5, 80], [6, 50]]) await property(number, String(value));
    }
    await treeSelect(ids[0]); await clickFigure(1, true); await groupCommand('menu_create_group');
    innerId = await parent(editor!, '#my_svg', ids[0]); expect(innerId).not.toBe(baseId);
    expect(await parent(editor!, '#my_svg', ids[1])).toBe(innerId); await treeSelect(innerId); await property(1, 'Внутренняя группа');
    await clickFigure(2, true); await groupCommand('menu_create_group');
    outerId = await parent(editor!, '#my_svg', innerId); expect(outerId).not.toBe(baseId); expect(outerId).not.toBe(innerId);
    expect(await parent(editor!, '#my_svg', ids[2])).toBe(outerId); await treeSelect(outerId); await property(1, 'Внешняя группа');
  });
  const enter = async () => { await editor!.getByTitle('Войти в группу', { exact: true }).click(); };
  const exit = async () => { await editor!.getByTitle('Выйти из группы', { exact: true }).click(); };
  const check = async (target: Page, root: string, nested: boolean) => {
    for (const [index, elementId] of ids.entries()) {
      await expect(element(target, root, elementId)).toBeVisible();
      const actual = await position(target, root, elementId);
      for (const key of ['x', 'y', 'width', 'height'] as const) expect(actual[key], `${index + 1}: ${key}`).toBeCloseTo(expected[index][key], 2);
      expect(await element(target, root, elementId).evaluate(node => Number(getComputedStyle(node).opacity))).toBeCloseTo(expected[index].opacity, 6);
      expect(await parent(target, root, elementId)).toBe(nested ? index < 2 ? innerId : index === 2 ? outerId : baseId : baseId);
    }
    if (nested) expect(await parent(target, root, innerId)).toBe(outerId);
    else for (const groupId of [innerId, outerId]) await expect(element(target, root, groupId)).toHaveCount(0);
  };
  await test.step('Войти на оба уровня и изменить свойства детей', async () => {
    await clickFigure(0); await expect(selectedId()).toHaveText(outerId); await enter();
    await clickFigure(0); await expect(selectedId()).toHaveText(innerId); await enter();
    await clickFigure(0); await expect(selectedId()).toHaveText(ids[0]);
    await property(5, '100');
    expect((await position(editor!, '#my_svg', ids[0])).width).toBeCloseTo(100, 2);
    expect((await position(editor!, '#my_svg', ids[1])).width).toBeCloseTo(80, 2);
    await clickFigure(1, true);
    await property(3, '110'); await property(15, '0.6');
    for (const index of [0, 1]) { expected[index].width = 110; expected[index].opacity = 0.6; }
    await saveMnemonicEditor(editor!); await editor!.close(); await openList();
    editor = await openMnemonicEditor(page, name); await check(editor, '#my_svg', true);
  });
  await test.step('Выйти по уровням и переместить внешнюю группу', async () => {
    await clickFigure(0); await expect(selectedId()).toHaveText(outerId); await enter();
    await clickFigure(0); await expect(selectedId()).toHaveText(innerId); await enter();
    await exit(); await clickFigure(0); await expect(selectedId()).toHaveText(innerId);
    await clickFigure(2); await expect(selectedId()).toHaveText(ids[2]); await property(6, '70'); expected[2].height = 70;
    await exit(); await clickFigure(0); await expect(selectedId()).toHaveText(outerId);
    for (const [number, delta] of [[3, 80], [4, 40]]) {
      const input = editor!.locator(`#table_option input[num_elem="${number}"]`);
      await property(number, String(Number(await input.inputValue()) + delta));
    }
    for (const index of [0, 1, 2]) { expected[index].x += 80; expected[index].y += 40; }
    await check(editor!, '#my_svg', true); await saveMnemonicEditor(editor!); await editor!.close(); await openList();
    editor = await openMnemonicEditor(page, name); await check(editor, '#my_svg', true);
  });
  const view = async () => {
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/open_mnemonic/${id}/`);
    await page.locator('#menu_main').getByText(name, { exact: true }).click(); expect((await loaded).ok()).toBe(true);
    await expect(page.locator('#main > svg#my_svg')).toBeVisible();
  };
  await test.step('Проверить вложенные группы в просмотре', async () => {
    await editor!.close(); await ensureMenuLink(page, name, name, created => { menuId = created; });
    await view(); await check(page, '#main > svg#my_svg', true);
    await info.attach('Иерархия и геометрия групп', { body: JSON.stringify({ innerId, outerId, ids, expected }), contentType: 'application/json' });
  });
  await test.step('Разгруппировать по уровням без изменения геометрии', async () => {
    await openList(); editor = await openMnemonicEditor(page, name);
    await clickFigure(0); await expect(selectedId()).toHaveText(outerId); await enter();
    await clickFigure(0); await expect(selectedId()).toHaveText(innerId); await groupCommand('menu_free_group');
    for (const elementId of ids.slice(0, 3)) expect(await parent(editor!, '#my_svg', elementId)).toBe(outerId);
    await exit(); await clickFigure(0); await expect(selectedId()).toHaveText(outerId); await groupCommand('menu_free_group');
    for (const elementId of ids) expect(await parent(editor!, '#my_svg', elementId)).toBe(baseId);
    await saveMnemonicEditor(editor!); await editor!.close(); await openList(); editor = await openMnemonicEditor(page, name);
    await check(editor, '#my_svg', false); await editor.close(); await view(); await check(page, '#main > svg#my_svg', false);
  });
});
