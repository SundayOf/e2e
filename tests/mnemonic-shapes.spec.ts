import type { Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { deleteMnemonic, ensureMnemonic, openMnemonicEditor, saveMnemonicEditor } from './helpers/mnemonic';
import { deleteMenuLink, ensureMenuLink } from './helpers/menu';
import { ensureProject, openProject, projectName, signIn } from './helpers/scada';

test.use({ actionTimeout: 10_000, recoveryKinds: ['mnemonic', 'menu_item'] });

test('Окружность, эллипс, многоугольник и таблица сохраняют свойства', { tag: ['@mnemonic', '@base', '@case-0189'] }, async ({ page, onCleanup }, info) => {
  test.setTimeout(300_000);
  const name = 'Схема';
  let id = '';
  let menuId = '';
  let editor: Page | undefined;
  const shapes: { id: string; kind: string; name: string; width: number; height: number; box?: { x: number; y: number; width: number; height: number } }[] = [];
  const openList = async () => {
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/edit_mnemonics/' && r.ok());
    await page.locator('#panel_right [title="Мнемосхемы"]').click();
    await (await loaded).finished();
  };
  onCleanup(async () => {
    if (editor && !editor.isClosed()) {
      if (info.status !== info.expectedStatus) {
        const path = info.outputPath('Фигуры перед очисткой.png');
        await editor.screenshot({ path, timeout: 2000 }).then(() => info.attach('Фигуры перед очисткой', { path, contentType: 'image/png' })).catch(() => {});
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
  await ensureProject(page, projectName);
  await openProject(page, projectName);
  await ensureMnemonic(page, name, created => { id = created; });
  editor = await openMnemonicEditor(page, name);
  const property = async (number: number, value: string) => {
    await editor!.locator('label[for="element_box_tab"]').click();
    const field = editor!.locator(`#table_option input[num_elem="${number}"]`);
    await field.fill(value);
    await field.press('Tab');
  };
  const select = async (elementId: string) => {
    await editor!.locator('label[for="tree_elements_box_tab"]').click();
    await editor!.locator(`#div_tree_elements_box #tree_${elementId} > span`).click();
  };
  const namedField = (label: string) => editor!.locator('#table_option td').filter({ hasText: new RegExp(`^\\s*${label}:?\\s*$`, 'i') }).locator('xpath=parent::tr').locator('input:visible:enabled');
  const formField = (label: string) => editor!.locator('#edit_obj_form #table_param_edit_obj td').filter({ hasText: new RegExp(`^\\s*${label}:?\\s*$`) }).locator('xpath=parent::tr').locator('input, select');
  const settings = async (values: Record<string, string>) => {
    await expect(editor!.locator('#edit_obj_form')).toBeVisible();
    for (const [label, value] of Object.entries(values)) {
      const field = formField(label);
      if (await field.evaluate(node => node.tagName === 'SELECT')) await field.selectOption(value);
      else await field.fill(value);
    }
    await editor!.locator('#edit_obj_form #save').click();
    await expect(editor!.locator('#edit_obj_form')).toBeHidden();
  };
  const geometry = (target: Page, selector: string) => target.locator(selector).evaluate(node => {
    const element = node as SVGGraphicsElement;
    // Масштаб рабочего слоя редактора не является геометрией сохранённой фигуры.
    let matrix = new DOMMatrix();
    for (let index = 0; index < element.transform.baseVal.numberOfItems; index++) matrix = matrix.multiply(element.transform.baseVal.getItem(index).matrix);
    const box = element.getBBox();
    const points = [[box.x, box.y], [box.x + box.width, box.y + box.height]].map(([x, y]) => new DOMPoint(x, y).matrixTransform(matrix));
    return { x: points[0].x, y: points[0].y, width: points[1].x - points[0].x, height: points[1].y - points[0].y };
  });
  const definitions = [
    { kind: 'circle', name: 'Окружность', selector: 'circle[id]', width: 120, height: 120 },
    { kind: 'ellipse', name: 'Эллипс', selector: 'ellipse[id]', width: 180, height: 100 },
    { kind: 'polygon', name: 'Многоугольник', selector: 'path[os_type_obj="polygon"]', width: 140, height: 100 },
    { kind: 'table', name: 'Таблица', selector: 'g[os_type_obj="table"]', width: 300, height: 150 },
  ];
  for (const [index, definition] of definitions.entries()) await test.step(`Создать и изменить ${definition.name.toLowerCase()}`, async () => {
    const nodes = editor!.locator(`#my_svg ${definition.selector}`);
    const before = await nodes.evaluateAll(nodes => nodes.map(node => node.id));
    await editor!.locator(`.editor_${definition.kind}`).click();
    await editor!.locator('#canvas').click({ position: { x: 150 + (index % 2) * 300, y: 150 + Math.floor(index / 2) * 220 } });
    if (definition.kind === 'polygon') await settings({ 'Количество углов': '8', 'Радиус X': '70', 'Радиус Y': '50' });
    if (definition.kind === 'table') await settings({ 'Количество столбцов': '4', 'Ширина столбцов': '75', 'Количество строк': '3', 'Высота строк': '50', 'Вставить': '1' });
    await expect(nodes).toHaveCount(before.length + 1);
    const created = (await nodes.evaluateAll(nodes => nodes.map(node => node.id))).filter(value => !before.includes(value));
    expect(created).toHaveLength(1);
    const shape = { ...definition, id: created[0] };
    shapes.push(shape);
    await select(shape.id);
    if (shape.kind === 'circle' || shape.kind === 'ellipse') {
      await property(3, shape.kind === 'circle' ? '150' : '420');
      await property(4, '150');
      await property(5, shape.kind === 'circle' ? '60' : '90');
      if (shape.kind === 'ellipse') await property(6, '50');
    } else {
      await editor!.locator('label[for="element_box_tab"]').click();
      const before = await geometry(editor!, `#my_svg [id="${shape.id}"]`);
      for (const [label, delta] of [['X', 30], ['y', 20]] as const) {
        const field = namedField(label);
        await field.fill(String(Number(await field.inputValue()) + delta));
        await field.press('Tab');
      }
      const moved = await geometry(editor!, `#my_svg [id="${shape.id}"]`);
      expect(moved.x - before.x).toBeCloseTo(30, 2);
      expect(moved.y - before.y).toBeCloseTo(20, 2);
    }
    await editor!.locator('label[for="element_box_tab"]').click();
    await namedField('Название').fill(shape.name);
    await namedField('Название').press('Tab');
    const actual = await geometry(editor!, `#my_svg [id="${shape.id}"]`);
    expect(actual.width).toBeCloseTo(shape.width, 2);
    expect(actual.height).toBeCloseTo(shape.height, 2);
    shapes[shapes.length - 1].box = actual;
  });
  const check = async (target: Page, root: string) => {
    for (const shape of shapes) {
      const selector = `${root} [id="${shape.id}"]`;
      await expect(target.locator(selector)).toBeVisible();
      const actual = await geometry(target, selector);
      for (const key of ['x', 'y', 'width', 'height'] as const) expect(actual[key], `${shape.name}: ${key}`).toBeCloseTo(shape.box![key], 2);
      if (shape.kind === 'polygon') for (const [attribute, value] of Object.entries({ os_count_angle: '8', os_rx: '70', os_ry: '50' })) await expect(target.locator(selector)).toHaveAttribute(attribute, value);
      if (shape.kind === 'table') {
        for (const [attribute, value] of Object.entries({ os_count_col: '4', os_width_col: '75', os_count_row: '3', os_height_row: '50' })) await expect(target.locator(selector)).toHaveAttribute(attribute, value);
        await expect(target.locator(`${selector} text`)).toHaveCount(12);
        await expect(target.locator(`${selector} [id="${shape.id}_1_1"]`)).toHaveText('t1_1');
        await expect(target.locator(`${selector} [id="${shape.id}_grid"]`)).toBeVisible();
      }
    }
  };
  await test.step('Сохранить и заново открыть редактор', async () => {
    await saveMnemonicEditor(editor!);
    await editor!.close();
    await openList();
    editor = await openMnemonicEditor(page, name);
    await check(editor, '#my_svg');
    for (const shape of shapes) await expect(editor.locator(`#my_svg [id="${shape.id}"]`)).toHaveAttribute('desc', shape.name);
  });
  const view = async () => {
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/open_mnemonic/${id}/`);
    await page.locator('#menu_main').getByText(name, { exact: true }).click();
    expect((await loaded).ok()).toBe(true);
    await expect(page.locator('#main > svg#my_svg')).toBeVisible();
  };
  await test.step('Проверить фигуры и таблицу в просмотре', async () => {
    await editor!.close();
    await ensureMenuLink(page, name, name, created => { menuId = created; });
    await view();
    await check(page, '#main > svg#my_svg');
    await info.attach('Геометрия фигур и таблицы', { body: JSON.stringify({ mnemonicId: id, shapes }), contentType: 'application/json' });
  });
  await test.step('Удалить элементы и проверить сохранённый результат', async () => {
    await openList();
    editor = await openMnemonicEditor(page, name);
    for (const [index, shape] of shapes.entries()) {
      await select(shape.id);
      await editor.keyboard.press('Delete');
      await expect(editor.locator(`#my_svg [id="${shape.id}"]`)).toHaveAttribute('os_remove', '1');
      for (const other of shapes.slice(index + 1)) await expect(editor.locator(`#my_svg [id="${other.id}"]`)).toBeVisible();
    }
    await saveMnemonicEditor(editor);
    await editor.close();
    editor = await openMnemonicEditor(page, name);
    for (const shape of shapes) await expect(editor.locator(`#my_svg [id="${shape.id}"]`)).toHaveCount(0);
    await editor.close();
    await view();
    for (const shape of shapes) await expect(page.locator(`#main > svg#my_svg [id="${shape.id}"]`)).toHaveCount(0);
  });
});
