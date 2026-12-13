import { addMnemonicElement, addMnemonicRule, expect, test } from './helpers/mnemonic-scene';
import { saveMnemonicEditor } from './helpers/mnemonic';

test.use({ actionTimeout: 10_000, recoveryKinds: ['device', 'tag', 'mnemonic', 'menu_item'] });

test('Высота, цвет и текст изменяются по своему тегу без переоткрытия схемы', { tag: ['@mnemonic', '@base', '@case-0181'] }, async ({ page, scene }, info) => {
  test.setTimeout(120_000);
  let rectId = '';
  let textId = '';
  await test.step('Создать фигуру, текст и четыре правила', async () => {
    rectId = await addMnemonicElement(scene.editor, 'rect');
    textId = await addMnemonicElement(scene.editor, 'text');
    await addMnemonicRule(scene, rectId, 0, { height: '=20+#' });
    await addMnemonicRule(scene, rectId, 0, { fill: '#008000' }, { operator: 'less', value: 50 });
    await addMnemonicRule(scene, rectId, 0, { fill: '#ff0000' }, { operator: 'more_equal', value: 50 });
    await addMnemonicRule(scene, textId, 0, { text: 'Значение: #' });
  });
  const readRules = () => scene.editor.locator('#my_svg os_rule').evaluateAll(nodes => nodes.map(node => ({
    id: node.id, tagId: node.getAttribute('os_tag_id'), body: JSON.parse(node.textContent!),
  })));
  await test.step('Сохранить и перечитать правила и источники', async () => {
    const before = await readRules();
    expect(before).toHaveLength(4);
    expect(before.every(rule => rule.tagId === scene.tags[0].id)).toBe(true);
    await saveMnemonicEditor(scene.editor);
    await scene.openEditor();
    expect(await readRules()).toEqual(before);
    await scene.editor.close();
    await scene.openView();
  });
  const rect = page.locator(`#main > svg#my_svg [id="${rectId}"]`);
  const text = page.locator(`#main > svg#my_svg [id="${textId}"]`);
  // shortcut: подпись без tspan; многострочный текст требует отдельной проверки отображаемых строк.
  const renderedText = () => text.evaluate(node => [...node.childNodes].filter(child => child.nodeType === Node.TEXT_NODE).map(child => child.textContent).join('').trim());
  const check = async (value: number) => {
    await expect(rect).toBeVisible();
    await expect(rect).toHaveAttribute('height', String(20 + value));
    await expect.poll(() => rect.evaluate(node => (node as SVGGraphicsElement).getBBox().height)).toBe(20 + value);
    await expect(rect).toHaveCSS('fill', value < 50 ? 'rgb(0, 128, 0)' : 'rgb(255, 0, 0)');
    await expect.poll(renderedText).toBe(`Значение: ${value}`);
  };
  await check(0);
  let openings = 0;
  let navigations = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === `/open_mnemonic/${scene.id}/`) openings++; });
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++; });
  const samples: unknown[] = [];
  await test.step('Изменять источник и проверять геометрию, цвет и текст', async () => {
    for (const value of [10, 50, 75, 10]) {
      await scene.write(0, value);
      await check(value);
      samples.push({ value, height: await rect.getAttribute('height'), fill: await rect.evaluate(node => getComputedStyle(node).fill), text: await renderedText() });
    }
  });
  await test.step('Контрольный тег не изменяет элементы', async () => {
    await scene.write(1, 999);
    // shortcut: окно 1 с не является SLA; при требованиях к поздним обновлениям расширить наблюдение.
    await page.waitForTimeout(1000);
    await check(10);
    expect(openings, 'Схема не открывалась повторно').toBe(0);
    expect(navigations, 'Страница не перезагружалась').toBe(0);
  });
  await info.attach('Динамика собственных элементов', { body: JSON.stringify({ mnemonicId: scene.id, rectId, textId, tags: scene.tags, samples, openings, navigations }), contentType: 'application/json' });
  const path = info.outputPath('Динамика схемы.png');
  await page.screenshot({ path });
  await info.attach('Динамика схемы', { path, contentType: 'image/png' });
});

test('Шесть сравнений правильно работают на границе значения', { tag: ['@mnemonic', '@base', '@case-0182'] }, async ({ page, scene }, info) => {
  test.setTimeout(150_000);
  const operators = ['less', 'less_equal', 'equal', 'not_equal', 'more_equal', 'more'] as const;
  const markers: { id: string; operator: typeof operators[number] }[] = [];
  await test.step('Создать отдельный индикатор для каждого сравнения', async () => {
    for (const [index, operator] of operators.entries()) {
      const id = await addMnemonicElement(scene.editor, 'rect');
      markers.push({ id, operator });
      for (const [number, value] of [[1, `Прямоугольник ${index + 1}`], [3, 40 + index * 130], [4, 80], [5, 90], [6, 80]]) {
        const field = scene.editor.locator(`#table_option input[num_elem="${number}"]`);
        await field.fill(String(value));
        await field.press('Tab');
      }
      await addMnemonicRule(scene, id, 0, { height: '=20+#' }, { operator, value: 50 });
    }
  });
  const rules = () => scene.editor.locator('#my_svg os_rule').evaluateAll(nodes => nodes.map(node => ({ id: node.id, source: node.getAttribute('os_tag_id'), body: JSON.parse(node.textContent!) })));
  await test.step('Перечитать сохранённые шесть правил', async () => {
    const saved = await rules();
    expect(saved).toHaveLength(6);
    expect(saved.every(rule => rule.source === scene.tags[0].id)).toBe(true);
    await saveMnemonicEditor(scene.editor);
    await scene.openEditor();
    expect(await rules()).toEqual(saved);
    await scene.editor.close();
    await scene.openView();
  });
  let reopenings = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === `/open_mnemonic/${scene.id}/`) reopenings++; });
  const samples: unknown[] = [];
  const snapshot = () => page.locator('#main > svg#my_svg').evaluate((svg, ids) => ids.map(id => {
    const node = svg.querySelector(`[id="${id}"]`);
    if (!(node instanceof SVGRectElement)) throw new Error(`Не найдена фигура ${id}`);
    return { id, attribute: Number(node.getAttribute('height')), height: node.getBBox().height };
  }), markers.map(marker => marker.id));
  await test.step('Проверить значения по обе стороны и на самой границе', async () => {
    for (const { value, expected } of [
      { value: 49.5, expected: [true, true, false, true, false, false] },
      { value: 50, expected: [false, true, true, false, true, false] },
      { value: 50.5, expected: [false, false, false, true, true, true] },
    ]) {
      await scene.write(0, value);
      const applied = async () => (await snapshot()).map(row => [row.attribute === 20 + value, row.height === 20 + value]);
      const expectedState = expected.map(value => [value, value]);
      // Новая высота уникальна для каждого входа; три истинных правила подтверждают обработку свежего значения.
      await expect.poll(applied).toEqual(expectedState);
      // shortcut: окно 1 с не является SLA; при требованиях к поздним обновлениям расширить наблюдение.
      await page.waitForTimeout(1000);
      expect(await applied()).toEqual(expectedState);
      for (const marker of markers) await expect(page.locator(`#main > svg#my_svg [id="${marker.id}"]`)).toBeVisible();
      samples.push({ value, expected, actual: await snapshot() });
    }
    expect(reopenings).toBe(0);
  });
  await info.attach('Сравнения на границе', { body: JSON.stringify({ mnemonicId: scene.id, source: scene.tags[0], markers, samples, reopenings }), contentType: 'application/json' });
  const path = info.outputPath('Условия на границе.png');
  await page.screenshot({ path });
  await info.attach('Условия на границе', { path, contentType: 'image/png' });
});

test('Порядок одновременно истинных правил меняет результат', { tag: ['@mnemonic', '@base', '@case-0183'] }, async ({ page, scene }, info) => {
  test.setTimeout(150_000);
  const rectId = await addMnemonicElement(scene.editor, 'rect');
  for (const [number, value] of [[3, 80], [4, 80], [5, 90]]) {
    const field = scene.editor.locator(`#table_option input[num_elem="${number}"]`);
    await field.fill(String(value));
    await field.press('Tab');
  }
  const markerId = await addMnemonicElement(scene.editor, 'rect');
  for (const [number, value] of [[3, 260], [4, 80], [5, 90]]) {
    const field = scene.editor.locator(`#table_option input[num_elem="${number}"]`);
    await field.fill(String(value));
    await field.press('Tab');
  }
  const first = await addMnemonicRule(scene, rectId, 0, { height: '30' }, { operator: 'more_equal', value: 0 });
  const second = await addMnemonicRule(scene, rectId, 0, { height: '60' }, { operator: 'more_equal', value: 10 });
  await addMnemonicRule(scene, markerId, 0, { height: '=20+#' });
  const order = () => scene.editor.locator(`#my_svg [id="${rectId}"] os_rule`).evaluateAll(nodes => nodes.map(node => node.id));
  await saveMnemonicEditor(scene.editor);
  await scene.openEditor();
  expect(await order()).toEqual([first, second]);
  await scene.editor.close();
  await scene.openView();
  const rect = page.locator(`#main > svg#my_svg [id="${rectId}"]`);
  const marker = page.locator(`#main > svg#my_svg [id="${markerId}"]`);
  const received = async (value: number) => {
    await expect(marker).toHaveAttribute('height', String(20 + value));
  };
  const observations: unknown[] = [];
  let initial = 0;
  await test.step('Проверить отдельное правило и два истинных правила', async () => {
    await scene.write(0, 5);
    await received(5);
    await expect(rect).toHaveAttribute('height', '30');
    await scene.write(0, 15);
    await received(15);
    await expect(rect).toHaveAttribute('height', /^(30|60)$/);
    initial = Number(await rect.getAttribute('height'));
    observations.push({ order: [first, second], value: 15, height: initial, winner: initial === 30 ? first : second });
  });
  const moveUp = async (ruleId: string, expected: string[]) => {
    await scene.openEditor();
    const editor = scene.editor;
    await editor.locator('label[for="tree_elements_box_tab"]').click();
    await editor.locator(`#div_tree_elements_box #tree_${rectId} > span`).click();
    const rulesId = (await editor.locator(`#my_svg [id="${rectId}"] os_rules`).getAttribute('id'))!;
    const panel = editor.locator('#div_tree_option_tags');
    for (const id of [rectId, rulesId]) {
      await expect(panel.locator(`#tree_${id}`)).toBeVisible();
      const collapsed = panel.locator(`#tree_${id} > .btn_tree_plus`);
      if (await collapsed.isVisible()) await collapsed.click();
    }
    await panel.locator(`tr[row_id="${ruleId}"] > td.arrow_up2`).click();
    await expect.poll(order).toEqual(expected);
    await saveMnemonicEditor(editor);
    await scene.openEditor();
    expect(await order()).toEqual(expected);
    await scene.editor.close();
    await scene.openView();
    await received(15);
  };
  await test.step('Переставить правило и подтвердить смену приоритета', async () => {
    await moveUp(second, [second, first]);
    const expected = initial === 30 ? 60 : 30;
    await expect(rect).toHaveAttribute('height', String(expected));
    await scene.write(0, 5);
    await received(5);
    await expect(rect).toHaveAttribute('height', '30');
    await scene.write(0, 15);
    await received(15);
    await expect(rect).toHaveAttribute('height', String(expected));
    observations.push({ order: [second, first], value: 15, height: expected, winner: expected === 30 ? first : second });
  });
  await test.step('Вернуть порядок и исходный результат', async () => {
    await moveUp(first, [first, second]);
    await expect(rect).toHaveAttribute('height', String(initial));
    observations.push({ order: [first, second], value: 15, height: Number(await rect.getAttribute('height')) });
  });
  await info.attach('Порядок и результат правил', { body: JSON.stringify({ mnemonicId: scene.id, rectId, markerId, observations,
    observedWinnerPosition: initial === 30 ? 'first' : 'last', helpDefinesWinnerPosition: false }), contentType: 'application/json' });
  const path = info.outputPath('Порядок правил.png');
  await page.screenshot({ path });
  await info.attach('Порядок правил', { path, contentType: 'image/png' });
});
