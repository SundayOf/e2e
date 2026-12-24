import type { Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { ensureMnemonic, openMnemonicEditor, saveMnemonicEditor } from './helpers/mnemonic';
import { ensureMenuLink } from './helpers/menu';
import { newRecoveryJournal, recoverResources } from './helpers/recovery';
import { openProject, projectName, signIn, waitForIdle } from './helpers/scada';

test.use({ actionTimeout: 10_000, recoveryKinds: ['mnemonic', 'menu_item'] });

test('Настройки представления схемы сохраняются и меняют отображение', { tag: ['@mnemonic', '@base', '@case-0217'] }, async ({ page, browser, onCleanup }, info) => {
  test.setTimeout(300_000);
  let editor: Page | undefined, id = '';
  const ids: string[] = [];
  const originalViewport = page.viewportSize();
  const openList = async () => {
    await page.setViewportSize({ width: 1600, height: 900 });
    const loaded = page.waitForResponse(r => r.ok() && new URL(r.url()).pathname === '/edit_mnemonics/');
    await page.locator('#panel_right [title="Мнемосхемы"]').click(); await (await loaded).finished(); await waitForIdle(page);
  };
  onCleanup(async () => {
    if (info.status !== info.expectedStatus) for (const [index, target] of [page, editor].entries()) {
      if (!target || target.isClosed()) continue;
      const path = info.outputPath(`Представление перед очисткой ${index + 1}.png`);
      await target.screenshot({ path, timeout: 2000 }).then(() => info.attach(`Представление ${index + 1}`, { path, contentType: 'image/png' })).catch(() => {});
    }
    await editor?.close();
    if (originalViewport) await page.setViewportSize(originalViewport);
    await recoverResources(browser, newRecoveryJournal());
  });
  await signIn(page); await openProject(page, projectName); await openList();
  await expect(page.locator('#table_option tr[rec_id]').filter({ has: page.getByRole('cell', { name: 'Схема', exact: true }) }), 'Имя свободно').toHaveCount(0);
  await ensureMnemonic(page, 'Схема', created => { id = created; });
  editor = await openMnemonicEditor(page, 'Схема');
  const fields: Record<string, string | boolean> = {
    screen_active: true, screen_active2: false, screen_stretch: false, screen_stretch2: false,
    screen_ratio_x: '4', screen_ratio_y: '3', screen_ratio_x2: '3', screen_ratio_y2: '4',
    screen_align_gor: 'left', screen_align_ver: 'top', screen_align_gor2: 'left', screen_align_ver2: 'top',
    grid_size: '20', grid_opacity: true, grid_align: true,
  };
  const colors = { screen_fill: 'dbeafe', screen_fill2: 'dcfce7', grid_color: '336699' };
  const colorCss = { screen_fill: 'rgb(219, 234, 254)', screen_fill2: 'rgb(220, 252, 231)', grid_color: 'rgb(51, 102, 153)' };
  let gridEvidence = false;
  const options = async () => {
    await editor!.locator('#panel_top [title="Настройки"]').click();
    const form = editor!.locator('#options_form'); await expect(form).toBeVisible(); return form;
  };
  const readOptions = async () => {
    const form = await options();
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value === 'boolean' && key.startsWith('grid_')) {
        if (await form.locator(`#${key}`).isChecked() !== value && !gridEvidence) {
          gridEvidence = true; const path = info.outputPath('Сетка после повторного открытия.png');
          await editor!.screenshot({ path }); await info.attach('Сетка после повторного открытия', { path, contentType: 'image/png' });
          await info.attach('Настройки сетки после открытия', { body: JSON.stringify(await form.locator('input[id^="grid_"]').evaluateAll(nodes => nodes.map(node => ({ id: node.id, value: (node as HTMLInputElement).value, checked: (node as HTMLInputElement).checked })))), contentType: 'application/json' });
        }
        await expect.soft(form.locator(`#${key}`)).toBeChecked({ checked: value });
      }
      else if (typeof value === 'boolean') await expect(form.locator(`#${key}`)).toBeChecked({ checked: value });
      else await expect(form.locator(`#${key}`)).toHaveValue(value);
    }
    for (const [key, value] of Object.entries(colorCss)) await expect(form.locator(`#${key}`)).toHaveCSS('background-color', value);
    await form.locator('#form_cancel').click();
  };
  const configure = async (updates: Record<string, string | boolean>, setColors = false) => {
    Object.assign(fields, updates); const form = await options();
    for (const [key, value] of Object.entries(fields)) {
      const input = form.locator(`#${key}`);
      if (typeof value === 'boolean') await input.setChecked(value);
      else if (await input.evaluate(node => node.tagName === 'SELECT')) await input.selectOption(value);
      else await input.fill(value);
    }
    if (setColors) for (const [key, value] of Object.entries(colors)) {
      await form.locator(`#${key}`).click(); const color = editor!.locator('#color_dialog_lite:visible');
      await color.locator('input.Hex').fill(''); await color.locator('input.Hex').pressSequentially(value); await color.locator('input.Hex').press('Tab');
      await color.locator('input.Ok').click(); await expect(color).toBeHidden();
    }
    await form.locator('#form_ok').click(); await expect(form).toBeHidden();
    await saveMnemonicEditor(editor!); await editor!.close(); await openList();
    editor = await openMnemonicEditor(page, 'Схема'); await readOptions();
  };
  const draw = async (name: string, screen: string, x: number) => {
    await editor!.locator('[title="Прямоугольник"]').click();
    const before = await editor!.locator(`#${screen} rect[id]`).evaluateAll(nodes => nodes.map(node => node.id));
    const points = await editor!.locator(`#${screen}`).evaluate((node, x) => {
      const matrix = (node as SVGGraphicsElement).getScreenCTM()!;
      return [[x, 117], [x + 134, 203]].map(([x, y]) => { const p = new DOMPoint(x, y).matrixTransform(matrix); return { x: p.x, y: p.y }; });
    }, x);
    await editor!.mouse.move(points[0].x, points[0].y); await editor!.mouse.down();
    await editor!.mouse.move(points[1].x, points[1].y, { steps: 4 }); await editor!.mouse.up();
    const rects = editor!.locator(`#${screen} rect[id]`); await expect(rects).toHaveCount(before.length + 1);
    const created = (await rects.evaluateAll(nodes => nodes.map(node => node.id))).filter(id => !before.includes(id)); expect(created).toHaveLength(1);
    ids.push(created[0]);
    await editor!.locator('label[for="element_box_tab"]').click();
    const field = editor!.locator('#table_option input[num_elem="1"]'); await field.fill(name); await field.press('Tab');
    return created[0];
  };
  const box = (target: Page, element: string) => target.locator(`#my_svg [id="${element}"]`).evaluate(node => {
    return { x: Number(node.getAttribute('x')), y: Number(node.getAttribute('y')), width: Number(node.getAttribute('width')), height: Number(node.getAttribute('height')) };
  });
  await test.step('Настроить оба экрана и сетку, перечитать настройки', async () => { await configure({}, true); });
  let primary = '', alternate = '';
  await test.step('Проверить видимость сетки и реальную привязку фигур', async () => {
    const grid = editor!.locator('#content #grid'); await expect(grid).toBeVisible(); await expect(grid).toHaveCSS('stroke', colorCss.grid_color);
    expect(await grid.locator('line[x1="20"][x2="20"]').count()).toBe(1);
    primary = await draw('Основная', 'content', 113);
    const snapped = await box(editor!, primary);
    for (const value of Object.values(snapped)) expect(Math.abs(value / 20 - Math.round(value / 20))).toBeLessThan(0.01);
    await editor!.locator('#panel_top [title="Привязать к сетке"]').click(); fields.grid_align = false;
    const control = await draw('Контроль', 'content', 313); const free = await box(editor!, control);
    expect(Object.values(free).some(value => Math.abs(value / 20 - Math.round(value / 20)) > 0.1)).toBe(true);
    await editor!.locator('#panel_top [title="Сетка"]').click(); await expect(editor!.locator('#grid')).toHaveCount(0);
    await editor!.locator('#panel_top [title="Сетка"]').click(); await expect(editor!.locator('#content #grid')).toBeVisible();
    await info.attach('Настройки сетки перед сохранением', { body: JSON.stringify(await editor!.locator('#options_form input[id^="grid_"]').evaluateAll(nodes => nodes.map(node => ({ id: node.id, value: (node as HTMLInputElement).value, checked: (node as HTMLInputElement).checked })))), contentType: 'application/json' });
    await editor!.locator('#panel_top [title="Альтернативная мнемосхема"]').click();
    alternate = await draw('Альтернативная', 'content2', 113);
    await editor!.locator('#panel_top [title="Основная мнемосхема"]').click();
    await saveMnemonicEditor(editor!); await editor!.close(); await openList(); editor = await openMnemonicEditor(page, 'Схема'); await readOptions();
  });
  const originalBoxes = await Promise.all(ids.map(element => box(editor!, element)));
  const views: unknown[] = [];
  await ensureMenuLink(page, 'Схема', 'Схема');
  const openView = async () => {
    const loaded = page.waitForResponse(r => r.ok() && new URL(r.url()).pathname === `/open_mnemonic/${id}/`);
    await page.locator('#menu_main').getByText('Схема', { exact: true }).click(); await (await loaded).finished();
    await expect(page.locator('#main > svg#my_svg')).toBeVisible(); await waitForIdle(page);
  };
  const presentation = async (screen: number, stretch: boolean, horizontal: string, vertical: string) => {
    const selector = screen ? '#content2' : '#content', ratio = screen ? 4 / 3 : 3 / 4;
    await expect(page.locator(`#main > svg#my_svg [id="${screen ? alternate : primary}"]`)).toBeVisible();
    await expect(page.locator(`#main > svg#my_svg [id="${screen ? primary : alternate}"]`)).toBeHidden();
    await expect(page.locator('#main')).toHaveCSS('background-color', screen ? colorCss.screen_fill2 : colorCss.screen_fill);
    const measure = () => page.locator(`#main > svg#my_svg ${selector}`).evaluate((node, data) => {
      const svg = document.querySelector('#main > svg#my_svg') as SVGGraphicsElement;
      const main = document.querySelector('#main')!.getBoundingClientRect(), pane = document.querySelector('#panel_main2')!.getBoundingClientRect();
      const area = { width: Math.min(main.right, pane.right) - Math.max(main.left, pane.left), height: Math.min(main.bottom, pane.bottom) - Math.max(main.top, pane.top) };
      const r = svg.getBoundingClientRect();
      const m = svg.getCTM()!.inverse().multiply((node as SVGGraphicsElement).getCTM()!);
      const scale = Math.min(area.width / 1000, area.height / (1000 * data.ratio));
      const sx = data.stretch ? area.width / 1000 : scale, sy = data.stretch ? area.height / (1000 * data.ratio) : scale;
      const dx = data.stretch ? 0 : (area.width - 1000 * sx) * (data.horizontal === 'center' ? 0.5 : data.horizontal === 'right' ? 1 : 0);
      const dy = data.stretch ? 0 : (area.height - 1000 * data.ratio * sy) * (data.vertical === 'center' ? 0.5 : data.vertical === 'bottom' ? 1 : 0);
      const shape = svg.querySelector(`[id="${data.element}"]`)!.getBoundingClientRect();
      return { area: { width: area.width, height: area.height }, svg: { width: r.width, height: r.height }, shape: { width: shape.width, height: shape.height }, scale: { x: m.a, y: m.d },
        error: Math.max(Math.abs(r.width - area.width), Math.abs(r.height - area.height), Math.abs(m.a - sx) * 1000, Math.abs(m.d - sy) * 1000 * data.ratio, Math.abs(m.e - dx), Math.abs(m.f - dy), Math.abs(shape.width - data.box.width * sx), Math.abs(shape.height - data.box.height * sy)) };
    }, { ratio, stretch, horizontal, vertical, element: screen ? alternate : primary, box: originalBoxes[screen ? 2 : 0] });
    try {
      await expect.poll(async () => (await measure()).error, 'SVG и фигуры масштабируются по доступной области main').toBeLessThanOrEqual(2);
    } finally {
      const state = { screen, stretch, horizontal, vertical, viewport: page.viewportSize(), ...await measure() }; views.push(state);
      if (state.error > 2) await info.attach('Размеры области и фигуры при ошибке', { body: JSON.stringify(state), contentType: 'application/json' });
    }
    if (stretch || horizontal === 'center' && !fields.screen_active2 || screen === 1 && fields.screen_active && !stretch) {
      const size = page.viewportSize()!;
      const title = `${screen ? 'Альтернативная' : 'Основная'} ${stretch ? 'с растяжением' : 'без растяжения'} ${size.width}x${size.height}`;
      const path = info.outputPath(`${title}.png`); await page.screenshot({ path }); await info.attach(title, { path, contentType: 'image/png' });
    }
  };
  const wide = { width: 1600, height: 900 }, narrow = { width: 600, height: 900 };
  await test.step('Проверить пропорции и все варианты выравнивания при изменении окна', async () => {
    for (const [horizontal, vertical] of [['left', 'top'], ['center', 'center'], ['right', 'bottom']]) {
      await configure({ screen_align_gor: horizontal, screen_align_ver: vertical, screen_align_gor2: horizontal, screen_align_ver2: vertical });
      await page.setViewportSize(wide); await openView(); await presentation(0, false, horizontal, vertical);
      await page.setViewportSize(narrow); await presentation(0, false, horizontal, vertical);
    }
  });
  await test.step('Проверить альтернативный экран и флаги активности', async () => {
    await configure({ screen_active2: true });
    await page.setViewportSize(wide); await openView(); await presentation(0, false, 'right', 'bottom');
    await page.setViewportSize(narrow); await presentation(1, false, 'right', 'bottom');
    await configure({ screen_active: false });
    await page.setViewportSize(wide); await openView(); await presentation(1, false, 'right', 'bottom');
    await configure({ screen_active: true, screen_active2: false });
    await page.setViewportSize(wide); await openView(); await page.setViewportSize(narrow); await presentation(0, false, 'right', 'bottom');
  });
  await test.step('Проверить растяжение обоих экранов без сохранения пропорций', async () => {
    await configure({ screen_active2: true, screen_stretch: true, screen_stretch2: true });
    await page.setViewportSize(wide); await openView(); await presentation(0, true, 'right', 'bottom');
    await page.setViewportSize(narrow); await presentation(1, true, 'right', 'bottom');
    expect(await Promise.all(ids.map(element => box(editor!, element)))).toEqual(originalBoxes);
    await info.attach('Настройки представления', { body: JSON.stringify({ id, fields, colors, ids, originalBoxes, views }), contentType: 'application/json' });
  });
});
