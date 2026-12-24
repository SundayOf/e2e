import type { Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { deleteMnemonic, ensureMnemonic, openMnemonicEditor, saveMnemonicEditor } from './helpers/mnemonic';
import { addMnemonicElement } from './helpers/mnemonic-scene';
import { deleteMenuLink, ensureMenuLink } from './helpers/menu';
import { openProject, projectName, signIn } from './helpers/scada';

test.use({ actionTimeout: 10_000, recoveryKinds: ['mnemonic', 'menu_item'] });

test('Линии, дуга и кривые пути сохраняют координаты', { tag: ['@mnemonic', '@base', '@case-0191'] }, async ({ page, onCleanup }, info) => {
  test.setTimeout(300_000);
  const name = 'Схема';
  let id = '', menuId = '', pathId = '';
  let editor: Page | undefined;
  const openList = async () => {
    const loaded = page.waitForResponse(r => r.ok() && new URL(r.url()).pathname === '/edit_mnemonics/');
    await page.locator('#panel_right [title="Мнемосхемы"]').click();
    await (await loaded).finished();
  };
  onCleanup(async () => {
    if (editor && !editor.isClosed()) {
      if (info.status !== info.expectedStatus) {
        const path = info.outputPath('Путь перед очисткой.png');
        await editor.screenshot({ path, timeout: 2000 }).then(() => info.attach('Путь перед очисткой', { path, contentType: 'image/png' })).catch(() => {});
      }
      await editor.close();
    }
    if (!id && !menuId) return;
    await page.goto('/');
    await openProject(page, projectName);
    if (menuId) await deleteMenuLink(page, page.locator(`#panel_main2 #main .devices_tree_title[item_id="${menuId}"]`));
    if (id) {
      await openList();
      const row = page.locator(`#table_option tr[rec_id="${id}"]`);
      if (await row.count()) { await expect(row.getByRole('cell', { name, exact: true })).toBeVisible(); await deleteMnemonic(page, name); }
      await openList();
      await expect(row).toHaveCount(0);
    }
  });
  await signIn(page);
  await openProject(page, projectName);
  await ensureMnemonic(page, name, created => { id = created; });
  editor = await openMnemonicEditor(page, name);
  const controlId = await addMnemonicElement(editor, 'rect');
  const controlAttributes = async (target: Page, root: string) => target.locator(`${root} [id="${controlId}"]`).evaluate(node =>
    Object.fromEntries(['x', 'y', 'width', 'height', 'fill', 'stroke', 'transform'].map(key => [key, node.getAttribute(key)])));
  const control = await controlAttributes(editor, '#my_svg');
  const form = () => editor!.locator('#edit_path_form');
  const path = () => editor!.locator(`#my_svg [id="${pathId}"]`);
  const segments: { command: string; fields: Record<string, number>; values: number[]; close?: boolean }[] = [
    { command: 'M', fields: { x: 100, y: 100 }, values: [100, 100] },
    { command: 'L', fields: { x: 200, y: 100 }, values: [200, 100] },
    { command: 'V', fields: { y: 200 }, values: [200] },
    { command: 'H', fields: { x: 300 }, values: [300] },
    { command: 'A', fields: { rx: 60, ry: 40, x_axis_rotation: 30, x: 400, y: 250 }, values: [60, 40, 30, 1, 0, 400, 250] },
    { command: 'C', fields: { x1: 420, y1: 200, x2: 460, y2: 300, x: 500, y: 250 }, values: [420, 200, 460, 300, 500, 250] },
    { command: 'S', fields: { x2: 550, y2: 200, x: 600, y: 250 }, values: [550, 200, 600, 250] },
    { command: 'Q', fields: { x1: 620, y1: 300, x: 650, y: 250 }, values: [620, 300, 650, 250] },
    { command: 'T', fields: { x: 700, y: 250 }, values: [700, 250], close: true },
    { command: 'M', fields: { x: 750, y: 100 }, values: [750, 100] },
    { command: 'L', fields: { x: 800, y: 150 }, values: [800, 150] },
  ];
  const tools: Record<string, string> = { M: 'Указатель', L: 'Линия', V: 'Вертикальная линия', H: 'Горизонтальная линия', A: 'Дуга', C: 'Куб. кривая Безье (2т)', S: 'Куб. кривая Безье (1т)', Q: 'Кв. кривая Безье (2т)', T: 'Кв. кривая Безье (1т)' };
  const expectedPath = (count = segments.length) => segments.slice(0, count).map(s => s.command + s.values.join(' ') + (s.close ? 'z' : '')).join('');
  const field = async (key: string, value: number) => {
    const input = form().locator(`#${key}`);
    await input.fill(String(value));
    await input.press('Tab');
  };
  await test.step('Построить и настроить сегменты пути', async () => {
    const before = await editor!.locator('#my_svg path[id]').evaluateAll(nodes => nodes.map(n => n.id));
    await editor!.getByTitle('Произвольные фигуры, линии', { exact: true }).click();
    await expect(form()).toBeVisible();
    const created = (await editor!.locator('#my_svg path[id]').evaluateAll(nodes => nodes.map(n => n.id))).filter(value => !before.includes(value));
    expect(created).toHaveLength(1);
    pathId = created[0];
    for (const [index, segment] of segments.entries()) {
      const tool = editor!.getByTitle(tools[segment.command], { exact: true });
      // Первая точка автоматически включает линию; повторный клик отключает активный инструмент.
      if (!(await tool.getAttribute('class'))?.split(' ').includes('btn_path_select')) await tool.click();
      await expect(tool).toHaveClass(/\bbtn_path_select\b/);
      await editor!.locator('#canvas').click({ position: { x: 100, y: index ? 500 : 100 } });
      for (const [key, value] of Object.entries(segment.fields)) await field(key, value);
      if (segment.command === 'A') {
        await form().locator('#fields select[num_elem="3"]').selectOption({ label: 'Да' });
        await form().locator('#fields select[num_elem="4"]').selectOption({ label: 'Против часовой стрелки' });
      }
      if (segment.close) await form().locator('#fields select').last().selectOption({ label: 'Да' });
      await expect(path(), `Сегмент ${segment.command}`).toHaveAttribute('d', expectedPath(index + 1));
    }
    await form().locator('#save').click();
    await expect(form()).toBeHidden();
  });
  await test.step('Повторно открыть путь и изменить точку линии', async () => {
    // Середина bbox может попасть на маркер вращения; берём точку непосредственно на линии.
    const point = await path().evaluate(node => {
      const path = node as SVGPathElement;
      const screen = path.getPointAtLength(20).matrixTransform(path.getScreenCTM()!);
      return { x: screen.x, y: screen.y };
    });
    await editor!.mouse.dblclick(point.x, point.y);
    await expect(form()).toBeVisible();
    await form().getByText('Линия', { exact: true }).nth(0).click();
    await expect(form().locator('#x')).toHaveValue('200');
    await expect(form().locator('#y')).toHaveValue('100');
    await field('x', 220); await field('y', 130);
    segments[1].values = [220, 130];
    await expect(path()).toHaveAttribute('d', expectedPath());
    await form().locator('#save').click();
    await expect(form()).toBeHidden();
  });
  const check = async (target: Page, root: string) => {
    const element = target.locator(`${root} [id="${pathId}"]`);
    await expect(element).toBeVisible();
    await expect(element).toHaveAttribute('d', expectedPath());
    expect(await element.evaluate(node => (node as SVGPathElement).getTotalLength())).toBeGreaterThan(0);
    await expect(target.locator(`${root} [id="${controlId}"]`)).toBeVisible();
    expect(await controlAttributes(target, root)).toEqual(control);
  };
  await test.step('Сохранить путь и открыть редактор заново', async () => {
    await saveMnemonicEditor(editor!); await editor!.close(); await openList();
    editor = await openMnemonicEditor(page, name); await check(editor, '#my_svg');
  });
  const view = async () => {
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/open_mnemonic/${id}/`);
    await page.locator('#menu_main').getByText(name, { exact: true }).click();
    expect((await loaded).ok()).toBe(true);
    await expect(page.locator('#main > svg#my_svg')).toBeVisible();
  };
  await test.step('Проверить путь в просмотре', async () => {
    await editor!.close(); await ensureMenuLink(page, name, name, created => { menuId = created; });
    await view(); await check(page, '#main > svg#my_svg');
    await info.attach('Сегменты пути', { body: JSON.stringify({ mnemonicId: id, pathId, controlId, d: expectedPath() }), contentType: 'application/json' });
  });
  await test.step('Удалить путь и сохранить контрольный прямоугольник', async () => {
    await openList(); editor = await openMnemonicEditor(page, name);
    await editor.locator('label[for="tree_elements_box_tab"]').click();
    await editor.locator(`#div_tree_elements_box #tree_${pathId} > span`).click();
    await editor.keyboard.press('Delete'); await expect(path()).toHaveAttribute('os_remove', '1');
    expect(await controlAttributes(editor, '#my_svg')).toEqual(control);
    await saveMnemonicEditor(editor); await editor.close(); editor = await openMnemonicEditor(page, name);
    await expect(path()).toHaveCount(0); expect(await controlAttributes(editor, '#my_svg')).toEqual(control);
    await editor.close(); await view();
    await expect(page.locator(`#main > svg#my_svg [id="${pathId}"]`)).toHaveCount(0);
    expect(await controlAttributes(page, '#main > svg#my_svg')).toEqual(control);
  });
});
