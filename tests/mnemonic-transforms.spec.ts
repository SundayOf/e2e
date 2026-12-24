import type { Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { addMnemonicElement } from './helpers/mnemonic-scene';
import { deleteMnemonic, ensureMnemonic, openMnemonicEditor, saveMnemonicEditor } from './helpers/mnemonic';
import { deleteMenuLink, ensureMenuLink } from './helpers/menu';
import { ensureProject, openProject, projectName, signIn } from './helpers/scada';

test.use({ actionTimeout: 10_000, recoveryKinds: ['mnemonic', 'menu_item'] });

test('Поворот и отражение сохраняются без изменения соседней фигуры', { tag: ['@mnemonic', '@base', '@case-0190'] }, async ({ page, onCleanup }, info) => {
  test.setTimeout(300_000);
  let id = '';
  let menuId = '';
  let editor: Page | undefined;
  const name = 'Схема';
  const openList = async () => {
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/edit_mnemonics/' && r.ok());
    await page.locator('#panel_right [title="Мнемосхемы"]').click();
    await (await loaded).finished();
  };
  onCleanup(async () => {
    if (editor && !editor.isClosed()) {
      if (info.status !== info.expectedStatus) {
        const path = info.outputPath('Преобразования перед очисткой.png');
        await editor.screenshot({ path, timeout: 2000 }).then(() => info.attach('Преобразования', { path, contentType: 'image/png' })).catch(() => {});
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
    await field.fill(value); await field.press('Tab');
  };
  const texts: string[] = [];
  for (const [index, label] of ['Текст', 'Текст 2'].entries()) {
    texts.push(await addMnemonicElement(editor, 'text'));
    await property(14, label); await property(16, '28');
    await property(3, '260'); await property(4, String(180 + index * 160));
  }
  const control = await addMnemonicElement(editor, 'rect');
  const state = (target: Page, root: string, elementId: string) => target.locator(`${root} [id="${elementId}"]`).evaluate(node => {
    const element = node as SVGGraphicsElement;
    let m = new DOMMatrix();
    for (let i = 0; i < element.transform.baseVal.numberOfItems; i++) m = m.multiply(element.transform.baseVal.getItem(i).matrix);
    const box = element.getBBox();
    const corners = [[box.x, box.y], [box.x + box.width, box.y], [box.x, box.y + box.height], [box.x + box.width, box.y + box.height]].map(([x, y]) => new DOMPoint(x, y).matrixTransform(m));
    const xs = corners.map(p => p.x), ys = corners.map(p => p.y);
    const center = new DOMPoint(box.x + box.width / 2, box.y + box.height / 2).matrixTransform(m);
    return { model: { x: element.getAttribute('x'), y: element.getAttribute('y') }, matrix: [m.a, m.b, m.c, m.d, m.e, m.f], basis: [m.a / Math.hypot(m.a, m.b), m.b / Math.hypot(m.a, m.b), m.c / Math.hypot(m.c, m.d), m.d / Math.hypot(m.c, m.d)], center: [center.x, center.y], width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
  });
  const original = await Promise.all(texts.map(text => state(editor!, '#my_svg', text)));
  const unchanged = await state(editor, '#my_svg', control);
  const command = async (elementId: string, menuId: string, label: string) => {
    await editor!.locator('label[for="tree_elements_box_tab"]').click();
    await editor!.locator(`#div_tree_elements_box #tree_${elementId} > span`).click();
    const box = await editor!.locator(`#my_svg [id="${elementId}"]`).boundingBox();
    expect(box).not.toBeNull();
    await editor!.mouse.click(box!.x + box!.width / 4, box!.y + box!.height / 3, { button: 'right' });
    const menu = editor!.locator('#menu_svg:visible');
    await menu.getByRole('button', { name: 'Трансформация', exact: true }).hover();
    await menu.locator(`#${menuId} > button`).hover();
    await menu.locator(`#${menuId}`).getByRole('button', { name: label, exact: true }).click();
  };
  const check = async (index: number, basis: number[], rotated = false) => {
    const actual = await state(editor!, '#my_svg', texts[index]);
    actual.basis.forEach((value, i) => expect(value).toBeCloseTo(basis[i], 4));
    actual.center.forEach((value, i) => expect(value).toBeCloseTo(original[index].center[i], 2));
    expect(actual.width).toBeCloseTo(rotated ? original[index].height : original[index].width, 2);
    expect(actual.height).toBeCloseTo(rotated ? original[index].width : original[index].height, 2);
    expect(await state(editor!, '#my_svg', control)).toEqual(unchanged);
  };
  await test.step('Повернуть текст, вернуть и снова повернуть на 90 градусов', async () => {
    await command(texts[0], 'menu_rotate', '90°'); await check(0, [0, 1, -1, 0], true);
    await command(texts[0], 'menu_rotate', '-90°'); await check(0, [1, 0, 0, 1]);
    await command(texts[0], 'menu_rotate', '90°'); await check(0, [0, 1, -1, 0], true);
  });
  await test.step('Отразить второй текст по обеим осям и проверить возврат', async () => {
    for (const [label, basis] of [['По горизонтали', [-1, 0, 0, 1]], ['По вертикали', [1, 0, 0, -1]]] as const) {
      await command(texts[1], 'menu_mirror', label); await check(1, [...basis]);
      await command(texts[1], 'menu_mirror', label); await check(1, [1, 0, 0, 1]);
    }
    await command(texts[1], 'menu_mirror', 'По горизонтали'); await check(1, [-1, 0, 0, 1]);
  });
  const saved = await Promise.all([...texts, control].map(text => state(editor!, '#my_svg', text)));
  await saveMnemonicEditor(editor);
  await editor.close();
  await openList();
  editor = await openMnemonicEditor(page, name);
  const verify = async (target: Page, root: string) => {
    for (const [index, elementId] of [...texts, control].entries()) {
      await expect(target.locator(`${root} [id="${elementId}"]`)).toBeVisible();
      if (index < texts.length) await expect(target.locator(`${root} [id="${elementId}"]`)).toHaveCSS('font-size', '28px');
      await target.evaluate(() => document.fonts.ready.then(() => {}));
      const actual = await state(target, root, elementId);
      expect(actual.model).toEqual(saved[index].model);
      actual.matrix.forEach((value, i) => expect(value).toBeCloseTo(saved[index].matrix[i], 8));
      actual.basis.forEach((value, i) => expect(value).toBeCloseTo(saved[index].basis[i], 4));
      // Текст сверяем по координатам, матрице и шрифту: getBBox зависит от метрик шрифта в режиме просмотра.
      if (index === texts.length) {
        actual.center.forEach((value, i) => expect(value).toBeCloseTo(saved[index].center[i], 2));
        expect(actual.width).toBeCloseTo(saved[index].width, 2);
        expect(actual.height).toBeCloseTo(saved[index].height, 2);
      }
    }
  };
  await test.step('Проверить преобразования в свежем редакторе и просмотре', async () => {
    await verify(editor!, '#my_svg');
    await editor!.close();
    await ensureMenuLink(page, name, name, created => { menuId = created; });
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/open_mnemonic/${id}/`);
    await page.locator('#menu_main').getByText(name, { exact: true }).click();
    expect((await loaded).ok()).toBe(true);
    await verify(page, '#main > svg#my_svg');
    await info.attach('Поворот и отражение', { body: JSON.stringify({ mnemonicId: id, texts, control, saved }), contentType: 'application/json' });
  });
});
