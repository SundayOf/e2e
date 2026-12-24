import type { Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { deleteMnemonic, ensureMnemonic, openMnemonicEditor, saveMnemonicEditor } from './helpers/mnemonic';
import { addMnemonicElement } from './helpers/mnemonic-scene';
import { deleteMenuLink, ensureMenuLink } from './helpers/menu';
import { openProject, projectName, signIn, waitForIdle } from './helpers/scada';

type Gradient = {
  type: 'linearGradient' | 'radialGradient';
  coordinates: Record<string, number>;
  stops: { offset: number; color: string; opacity: number }[];
};

test.use({ actionTimeout: 10_000, recoveryKinds: ['mnemonic', 'menu_item'] });

test('Градиенты и оформление фигур сохраняются после открытия', { tag: ['@mnemonic', '@base', '@case-0192'] }, async ({ page, onCleanup }, info) => {
  test.setTimeout(300_000);
  const name = 'Схема';
  let id = '', menuId = '';
  let editor: Page | undefined;
  const openList = async () => {
    const loaded = page.waitForResponse(r => r.ok() && new URL(r.url()).pathname === '/edit_mnemonics/');
    await page.locator('#panel_right [title="Мнемосхемы"]').click();
    await (await loaded).finished();
  };
  onCleanup(async () => {
    if (editor && !editor.isClosed()) {
      if (info.status !== info.expectedStatus) {
        const path = info.outputPath('Градиенты перед очисткой.png');
        await editor.screenshot({ path, timeout: 2000 }).then(() => info.attach('Градиенты перед очисткой', { path, contentType: 'image/png' })).catch(() => {});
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
      await openList(); await expect(row).toHaveCount(0);
    }
  });
  await signIn(page); await openProject(page, projectName);
  await ensureMnemonic(page, name, created => { id = created; });
  editor = await openMnemonicEditor(page, name);
  const select = async (elementId: string) => {
    await editor!.locator('label[for="tree_elements_box_tab"]').click();
    await editor!.locator(`#div_tree_elements_box #tree_${elementId} > span`).click();
    await editor!.locator('label[for="element_box_tab"]').click();
  };
  const property = async (number: number, value: string) => {
    const field = editor!.locator(`#table_option input[num_elem="${number}"]`);
    await field.fill(value); await field.press('Tab');
  };
  const figures: string[] = [];
  for (const [index, title] of ['Линейный', 'Радиальный', 'Контроль'].entries()) {
    const elementId = await addMnemonicElement(editor, 'rect'); figures.push(elementId);
    await property(1, title); await property(3, String(100 + index * 300)); await property(4, '120');
    await property(5, '200'); await property(6, '140');
  }
  const [linearId, radialId, controlId] = figures;
  const appearance = (target: Page, root: string, elementId: string) => target.locator(`${root} [id="${elementId}"]`).evaluate(node => {
    const style = getComputedStyle(node);
    return {
      geometry: Object.fromEntries(['x', 'y', 'width', 'height', 'transform'].map(key => [key, node.getAttribute(key)])),
      fill: style.fill, opacity: Number(style.opacity), fillOpacity: Number(style.fillOpacity),
      stroke: style.stroke, strokeWidth: parseFloat(style.strokeWidth), strokeOpacity: Number(style.strokeOpacity),
      dash: style.strokeDasharray.match(/[\d.]+/g)?.map(Number) || [], join: style.strokeLinejoin,
    };
  });
  const control = await appearance(editor, '#my_svg', controlId);
  const linear: Gradient = { type: 'linearGradient', coordinates: { x1: 0.1, y1: 0.2, x2: 0.9, y2: 0.8 }, stops: [
    { offset: 0, color: 'ff0000', opacity: 1 }, { offset: 0.25, color: '00ff00', opacity: 0.5 }, { offset: 1, color: '0000ff', opacity: 1 },
  ] };
  const radial: Gradient = { type: 'radialGradient', coordinates: { r: 0.6, cx: 0.45, cy: 0.55, fx: 0.25, fy: 0.35 }, stops: [
    { offset: 0, color: 'ffff00', opacity: 1 }, { offset: 0.75, color: 'ff00ff', opacity: 0.4 }, { offset: 1, color: '00ffff', opacity: 1 },
  ] };
  const readGradient = (target: Page, root: string, elementId: string) => target.locator(`${root} [id="${elementId}"]`).evaluate(node => {
    const match = /#([^"')]+)["']?\)/.exec(getComputedStyle(node).fill);
    if (!match) throw new Error('Фигура не ссылается на градиент');
    const gradient = (node as SVGGraphicsElement).ownerSVGElement!.querySelector(`#${CSS.escape(match[1])}`);
    if (!gradient) throw new Error('Определение градиента отсутствует');
    const keys = gradient.localName === 'linearGradient' ? ['x1', 'y1', 'x2', 'y2'] : ['r', 'cx', 'cy', 'fx', 'fy'];
    return {
      type: gradient.localName,
      coordinates: Object.fromEntries(keys.map(key => {
        const value = gradient.getAttribute(key);
        return [key, value === null ? null : parseFloat(value) / (value.endsWith('%') ? 100 : 1)];
      })),
      stops: [...gradient.querySelectorAll('stop')].map(stop => {
        const style = getComputedStyle(stop);
        return { offset: stop.offset.baseVal, color: style.stopColor, opacity: Number(style.stopOpacity) };
      }),
    };
  });
  const checkGradient = async (target: Page, root: string, elementId: string, expected: Gradient) => {
    const actual = await readGradient(target, root, elementId);
    expect(actual.type).toBe(expected.type);
    for (const [key, value] of Object.entries(expected.coordinates)) expect(actual.coordinates[key], key).toBeCloseTo(value, 6);
    expect(actual.stops).toHaveLength(expected.stops.length);
    for (const [index, stop] of expected.stops.entries()) {
      expect(actual.stops[index].offset).toBeCloseTo(stop.offset, 6);
      const rgb = stop.color.match(/../g)!.map(part => parseInt(part, 16));
      expect(actual.stops[index].color).toBe(`rgb(${rgb.join(', ')})`);
      expect(actual.stops[index].opacity).toBeCloseTo(stop.opacity, 6);
    }
  };
  const openColor = async (elementId: string, channel: 'fill' | 'stroke') => {
    await select(elementId);
    const buttons = editor!.locator('#table_option td.arrow_down3').filter({ has: editor!.locator('svg rect') });
    await (channel === 'fill' ? buttons.last() : buttons.first()).click();
    const dialog = editor!.locator('#color_dialog:visible'); await expect(dialog).toBeVisible(); return dialog;
  };
  const enter = async (input: ReturnType<Page['locator']>, value: number | string) => {
    if (typeof value === 'number') {
      await input.fill(String(value)); await input.press('End');
    } else {
      await input.fill(''); await input.pressSequentially(value); await input.press('Tab');
    }
  };
  const setGradient = async (elementId: string, gradient: Gradient, edit = false) => {
    const dialog = await openColor(elementId, 'fill');
    if (!await dialog.locator('#gradient_tab').isChecked()) await dialog.locator('label[for="gradient_tab"]').click();
    const button = (text: string) => dialog.locator('.btn_add:visible').filter({ hasText: new RegExp(`^\\s*${text}\\s*$`) });
    await button(edit ? 'Редактировать' : 'Добавить').click();
    const kind = gradient.type === 'linearGradient' ? 'line' : 'radial';
    const tab = `edit_gradient_${kind}_tab`;
    if (!await dialog.locator(`#${tab}`).isChecked()) await dialog.locator(`label[for="${tab}"]`).click();
    for (const [key, value] of Object.entries(gradient.coordinates)) await enter(dialog.locator(`#table_option_edit_gradient_${kind} input[attr="${key}"]`), value);
    const stopTable = dialog.locator(`#table_option_edit_gradient_${kind}_stop`);
    // Завершить ввод до клика по кнопкам, которые перестраивают таблицу точек.
    await stopTable.getByText('Положение', { exact: true }).click();
    await waitForIdle(editor!);
    const rows = stopTable.locator('tr').filter({ has: editor!.locator('td.delete') });
    if (!edit) {
      await expect(rows).toHaveCount(2);
      await dialog.locator(`#add_${kind}_stop`).click(); await expect(rows).toHaveCount(3);
      await rows.last().locator('td.delete').click(); await expect(rows).toHaveCount(2);
      await dialog.locator(`#add_${kind}_stop`).click();
    }
    await expect(rows).toHaveCount(3);
    for (const [index, stop] of gradient.stops.entries()) {
      await stopTable.getByText('Положение', { exact: true }).click(); await waitForIdle(editor!);
      const row = rows.nth(index);
      await row.locator('td:nth-child(2)').click();
      const palette = editor!.locator('table.jPicker:visible'); await expect(palette).toBeVisible();
      await enter(palette.locator('input.Hex'), stop.color); await palette.locator('input.Ok').click(); await expect(palette).toBeHidden();
      await enter(row.locator('td:nth-child(3) input'), stop.opacity);
      await enter(row.locator('td:nth-child(1) input'), stop.offset);
    }
    await stopTable.getByText('Положение', { exact: true }).click();
    await waitForIdle(editor!);
    await button('Сохранить').click();
    await dialog.locator('#buttons_clr').getByText('Ок', { exact: true }).click(); await expect(dialog).toBeHidden();
  };
  await test.step('Создать линейный и радиальный градиенты с тремя точками', async () => {
    await setGradient(linearId, linear); await checkGradient(editor!, '#my_svg', linearId, linear);
    await setGradient(radialId, radial); await checkGradient(editor!, '#my_svg', radialId, radial);
    await checkGradient(editor!, '#my_svg', linearId, linear);
    expect(await appearance(editor!, '#my_svg', controlId)).toEqual(control);
  });
  await test.step('Изменить точку градиента и оформление выбранной фигуры', async () => {
    linear.coordinates.x2 = 0.7;
    linear.stops[1] = { offset: 0.6, color: 'ffaa00', opacity: 0.75 };
    await setGradient(linearId, linear, true);
    await property(9, '0.8'); await property(23, '0.6');
    await waitForIdle(editor!);
    const colors = await openColor(linearId, 'stroke');
    await colors.locator('label[for="color_tab"]').click();
    await enter(colors.locator('input.Hex:visible'), '112233'); await colors.locator('input.Ok:visible').click(); await expect(colors).toBeHidden();
    await property(17, '4'); await property(18, '0.5'); await property(19, '5 3');
    await editor!.locator('#table_option select[num_elem="20"]').selectOption('round');
    await waitForIdle(editor!);
    await checkGradient(editor!, '#my_svg', linearId, linear); await checkGradient(editor!, '#my_svg', radialId, radial);
    expect(await appearance(editor!, '#my_svg', controlId)).toEqual(control);
  });
  const check = async (target: Page, root: string) => {
    await checkGradient(target, root, linearId, linear); await checkGradient(target, root, radialId, radial);
    const style = await appearance(target, root, linearId);
    expect(style.opacity).toBeCloseTo(0.8, 6); expect(style.fillOpacity).toBeCloseTo(0.6, 6);
    expect(style.stroke).toBe('rgb(17, 34, 51)'); expect(style.strokeWidth).toBe(4); expect(style.strokeOpacity).toBeCloseTo(0.5, 6);
    expect(style.dash).toEqual([5, 3]); expect(style.join).toBe('round');
    expect(await appearance(target, root, controlId)).toEqual(control);
    for (const elementId of figures) await expect(target.locator(`${root} [id="${elementId}"]`)).toBeVisible();
  };
  await test.step('Сохранить и заново открыть редактор', async () => {
    await saveMnemonicEditor(editor!); await editor!.close(); await openList();
    editor = await openMnemonicEditor(page, name); await check(editor, '#my_svg');
  });
  await test.step('Проверить градиенты и оформление в просмотре', async () => {
    await editor!.close(); await ensureMenuLink(page, name, name, created => { menuId = created; });
    const opened = page.waitForResponse(r => new URL(r.url()).pathname === `/open_mnemonic/${id}/`);
    await page.locator('#menu_main').getByText(name, { exact: true }).click(); expect((await opened).ok()).toBe(true);
    await expect(page.locator('#main > svg#my_svg')).toBeVisible(); await check(page, '#main > svg#my_svg');
    await info.attach('Сохранённые градиенты', { body: JSON.stringify({ linear: await readGradient(page, '#my_svg', linearId), radial: await readGradient(page, '#my_svg', radialId) }), contentType: 'application/json' });
  });
});
