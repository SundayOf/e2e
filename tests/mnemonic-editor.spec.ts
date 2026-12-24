import type { Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { expect, test } from './helpers/test';
import { chooseTag, deleteTag, deleteVirtualDevice, ensureProject, ensureVirtualDevice, ensureVirtualTag, openDeviceTags, openDeviceTree, openProject, projectName, setTagValue, signIn } from './helpers/scada';
import { deleteMnemonic, ensureMnemonic, openMnemonicEditor, saveMnemonicEditor, selectTankLevelRect } from './helpers/mnemonic';
import { deleteMenuLink, ensureMenuLink } from './helpers/menu';

test.use({ recoveryKinds: ['mnemonic', 'menu_item'] });

test('Создание, изменение и удаление текста и прямоугольника', { tag: ['@mnemonic', '@base', '@case-0176'] }, async ({ page, onCleanup }, info) => {
  test.setTimeout(300_000);
  const name = 'Схема';
  let id = '';
  let menuId = '';
  let textId = '';
  let rectId = '';
  let textPosition: { x: string | null; y: string | null; transform: string };
  let editor: Page | undefined;
  const openList = async () => {
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/edit_mnemonics/' && r.ok());
    await page.locator('#panel_right [title="Мнемосхемы"]').click();
    await (await loaded).finished();
  };
  onCleanup(async () => {
    if (editor && !editor.isClosed()) {
      if (info.status !== info.expectedStatus) {
        const path = info.outputPath('Редактор перед очисткой.png');
        await editor.screenshot({ path, timeout: 3000 });
        await info.attach('Редактор перед очисткой', { path, contentType: 'image/png' });
      }
      await editor.close();
    }
    await page.goto('/');
    await openProject(page, projectName);
    if (menuId) await deleteMenuLink(page, page.locator(`#panel_main2 #main .devices_tree_title[item_id="${menuId}"]`));
    if (!id) return;
    await openList();
    const row = page.locator(`#table_option tr[rec_id="${id}"]`);
    if (await row.count()) {
      await expect(row.getByRole('cell', { name, exact: true })).toBeVisible();
      await deleteMnemonic(page, name);
    }
    await openList();
    await expect(row).toHaveCount(0);
  });

  await signIn(page);
  await ensureProject(page, projectName);
  await openProject(page, projectName);
  await test.step('Создать собственную схему', async () => {
    await ensureMnemonic(page, name, created => { id = created; });
    editor = await openMnemonicEditor(page, name);
  });
  const property = async (number: number, value: string) => {
    const field = editor!.locator(`#table_option input[num_elem="${number}"]`);
    await field.fill(value);
    await field.press('Tab');
  };
  const select = async (elementId: string) => {
    await editor!.locator('label[for="tree_elements_box_tab"]').click();
    await editor!.locator(`#tree_${elementId} span`).click();
  };
  await test.step('Добавить текст и изменить его свойства', async () => {
    const texts = editor!.locator('#my_svg text[id]');
    const before = await texts.evaluateAll(nodes => nodes.map(node => node.id));
    await editor!.locator('[title="Текст"]').click();
    await editor!.locator('#canvas').click({ position: { x: 200, y: 120 } });
    await expect(texts).toHaveCount(before.length + 1);
    textId = (await texts.evaluateAll(nodes => nodes.map(node => node.id))).find(value => !before.includes(value))!;
    expect(textId).toBeTruthy();
    await property(1, 'Текст');
    await property(14, 'Подпись');
    await property(16, '28');
    textPosition = await editor!.locator(`#my_svg [id="${textId}"]`).evaluate(node => ({ x: node.getAttribute('x'), y: node.getAttribute('y'), transform: getComputedStyle(node).transform }));
  });
  await test.step('Добавить прямоугольник и изменить его свойства', async () => {
    const rectangles = editor!.locator('#my_svg rect[id]');
    const before = await rectangles.evaluateAll(nodes => nodes.map(node => node.id));
    await editor!.locator('[title="Прямоугольник"]').click();
    const canvas = await editor!.locator('#canvas').boundingBox();
    expect(canvas).not.toBeNull();
    await editor!.mouse.move(canvas!.x + 250, canvas!.y + 230);
    await editor!.mouse.down();
    await editor!.mouse.move(canvas!.x + 400, canvas!.y + 310, { steps: 5 });
    await editor!.mouse.up();
    await expect(rectangles).toHaveCount(before.length + 1);
    rectId = (await rectangles.evaluateAll(nodes => nodes.map(node => node.id))).find(value => !before.includes(value))!;
    expect(rectId).toBeTruthy();
    await property(1, 'Прямоугольник');
    for (const [number, value] of [[3, 120], [4, 140], [5, 180], [6, 90]]) await property(number, String(value));
    await editor!.locator('#table_option td.arrow_down3').filter({ has: editor!.locator('svg rect') }).last().click();
    const colors = editor!.locator('#color_dialog:visible');
    await colors.locator('input.Hex').fill('');
    await colors.locator('input.Hex').pressSequentially('336699');
    await colors.locator('input.Hex').press('Tab');
    await colors.locator('input.Ok').click();
    await expect(colors).toBeHidden();
    await expect(editor!.locator(`#my_svg [id="${rectId}"]`)).toHaveCSS('fill', 'rgb(51, 102, 153)');
  });
  const checkContent = async (target: Page, selector: string) => {
    const svg = target.locator(selector);
    await expect(svg).toBeVisible();
    const text = svg.locator(`[id="${textId}"]`);
    const rect = svg.locator(`[id="${rectId}"]`);
    await expect(text).toHaveText('Подпись');
    await expect(text).toHaveCSS('font-size', '28px');
    expect(await text.evaluate(node => ({ x: node.getAttribute('x'), y: node.getAttribute('y'), transform: getComputedStyle(node).transform }))).toEqual(textPosition);
    await expect(rect).toHaveCSS('fill', 'rgb(51, 102, 153)');
    expect(await rect.getAttribute('transform'), 'Прямоугольник не имеет дополнительного преобразования').toBeNull();
    const actual = await rect.evaluate(node => {
      const box = (node as SVGGraphicsElement).getBBox();
      return { x: box.x, y: box.y, width: box.width, height: box.height };
    });
    for (const [key, value] of Object.entries({ x: 120, y: 140, width: 180, height: 90 })) expect(actual[key as keyof typeof actual], key).toBeCloseTo(value, 2);
  };
  await test.step('Сохранить и заново открыть редактор', async () => {
    await saveMnemonicEditor(editor!);
    await editor!.close();
    editor = await openMnemonicEditor(page, name);
    await checkContent(editor, '#my_svg');
    await expect(editor.locator(`#my_svg [id="${textId}"]`)).toHaveAttribute('desc', 'Текст');
    await expect(editor.locator(`#my_svg [id="${rectId}"]`)).toHaveAttribute('desc', 'Прямоугольник');
    await select(textId);
    await expect(editor.locator('#table_option input[num_elem="14"]')).toHaveValue('Подпись');
    await expect(editor.locator('#table_option input[num_elem="16"]')).toHaveValue('28');
    await select(rectId);
    for (const [number, value] of [[3, 120], [4, 140], [5, 180], [6, 90]]) await expect(editor.locator(`#table_option input[num_elem="${number}"]`)).toHaveValue(String(value));
    await info.attach('Сохранённые элементы', { body: JSON.stringify({ mnemonicId: id, textId, rectId, svg: await editor.locator('#my_svg').innerHTML() }), contentType: 'application/json' });
    await editor.close();
    editor = undefined;
  });
  const openView = async () => {
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/open_mnemonic/${id}/`);
    await page.locator('#menu_main').getByText(name, { exact: true }).click();
    const response = await loaded;
    expect(response.ok()).toBe(true);
    await response.finished();
    await expect(page.locator('#main > svg#my_svg')).toBeVisible();
  };
  await test.step('Проверить элементы в операторском просмотре', async () => {
    await ensureMenuLink(page, name, name, created => { menuId = created; });
    await openView();
    await checkContent(page, '#main > svg#my_svg');
    const path = info.outputPath('Сохранённая схема.png');
    await page.screenshot({ path });
    await info.attach('Сохранённая схема', { path, contentType: 'image/png' });
  });
  await test.step('Удалить элементы и перечитать схему', async () => {
    await openList();
    editor = await openMnemonicEditor(page, name);
    for (const elementId of [textId, rectId]) {
      await select(elementId);
      await editor.keyboard.press('Delete');
      await expect(editor.locator(`#my_svg [id="${elementId}"]`)).toHaveAttribute('os_remove', '1');
      await expect(editor.locator(`#my_svg [id="${elementId}"]`)).toBeHidden();
    }
    await saveMnemonicEditor(editor);
    await editor.close();
    editor = await openMnemonicEditor(page, name);
    for (const elementId of [textId, rectId]) await expect(editor.locator(`#my_svg [id="${elementId}"]`)).toHaveCount(0);
    await editor.close();
    editor = undefined;
    await openView();
    for (const elementId of [textId, rectId]) await expect(page.locator(`#main > svg#my_svg [id="${elementId}"]`)).toHaveCount(0);
    await expect(page.locator('#main > svg#my_svg')).not.toContainText('Подпись');
  });
});

test('Копирование, вставка, дублирование и вырезание элемента', { tag: ['@mnemonic', '@base', '@case-0180'] }, async ({ page, onCleanup }, info) => {
  test.setTimeout(300_000);
  const name = 'Схема';
  let id = '';
  let editor: Page | undefined;
  let sourceId = '';
  let copyId = '';
  let duplicateId = '';
  onCleanup(async () => {
    if (editor && !editor.isClosed()) {
      if (info.status !== info.expectedStatus) {
        const path = info.outputPath('Копии перед очисткой.png');
        await editor.screenshot({ path, timeout: 3000 });
        await info.attach('Копии перед очисткой', { path, contentType: 'image/png' });
      }
      await editor.close();
    }
    if (!id) return;
    await page.goto('/');
    await openProject(page, projectName);
    await page.locator('#panel_right [title="Мнемосхемы"]').click();
    await expect(page.locator(`#table_option tr[rec_id="${id}"]`)).toHaveCount(1);
    await deleteMnemonic(page, name);
    await expect(page.locator(`#table_option tr[rec_id="${id}"]`)).toHaveCount(0);
  });
  await signIn(page);
  await ensureProject(page, projectName);
  await openProject(page, projectName);
  await ensureMnemonic(page, name, created => { id = created; });
  editor = await openMnemonicEditor(page, name);
  const element = (elementId: string) => editor!.locator(`#my_svg [id="${elementId}"]`);
  const select = async (elementId: string) => {
    await editor!.locator('label[for="tree_elements_box_tab"]').click();
    await editor!.locator(`#div_tree_elements_box #tree_${elementId} span`).click();
  };
  const property = async (number: number, value: string) => {
    await editor!.locator('label[for="element_box_tab"]').click();
    const field = editor!.locator(`#table_option input[num_elem="${number}"]`);
    await expect(field).toBeVisible();
    await field.fill(value);
    await field.press('Tab');
  };
  const createCopy = async (key: string) => {
    const shapes = editor!.locator('#my_svg rect[id]:not([os_remove="1"])');
    const before = await shapes.evaluateAll(nodes => nodes.map(node => node.id));
    await editor!.keyboard.press(key);
    await expect(shapes).toHaveCount(before.length + 1);
    const created = (await shapes.evaluateAll(nodes => nodes.map(node => node.id))).filter(value => !before.includes(value));
    expect(created).toHaveLength(1);
    return created[0];
  };
  const copy = async (key: 'Control+C' | 'Control+X') => {
    const saved = editor!.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname.startsWith('/save_copy_objs/'));
    await editor!.keyboard.press(key);
    const response = await saved;
    expect(response.ok()).toBe(true);
    await response.finished();
  };
  const check = async (elementId: string, title: string, width: number) => {
    const shape = element(elementId);
    await expect(shape).toBeVisible();
    await expect(shape).toHaveAttribute('desc', title);
    await expect(shape).toHaveCSS('opacity', '0.4');
    const box = await shape.evaluate(node => {
      const box = (node as SVGGraphicsElement).getBBox();
      return { width: box.width, height: box.height };
    });
    expect(box.width).toBeCloseTo(width, 2);
    expect(box.height).toBeCloseTo(60, 2);
  };
  await test.step('Создать исходный прямоугольник', async () => {
    const shapes = editor!.locator('#my_svg rect[id]');
    const before = await shapes.evaluateAll(nodes => nodes.map(node => node.id));
    await editor!.locator('[title="Прямоугольник"]').click();
    const canvas = await editor!.locator('#canvas').boundingBox();
    expect(canvas).not.toBeNull();
    await editor!.mouse.move(canvas!.x + 100, canvas!.y + 120);
    await editor!.mouse.down();
    await editor!.mouse.move(canvas!.x + 200, canvas!.y + 180, { steps: 3 });
    await editor!.mouse.up();
    await expect(shapes).toHaveCount(before.length + 1);
    sourceId = (await shapes.evaluateAll(nodes => nodes.map(node => node.id))).find(value => !before.includes(value))!;
    expect(sourceId).toBeTruthy();
    for (const [number, value] of [[1, 'Прямоугольник'], [5, '100'], [6, '60'], [9, '0.4']] as const) await property(number, value);
    await check(sourceId, 'Прямоугольник', 100);
  });
  await test.step('Скопировать элемент и изменить только копию', async () => {
    await select(sourceId);
    await copy('Control+C');
    copyId = await createCopy('Control+V');
    expect(copyId).not.toBe(sourceId);
    await check(copyId, 'Прямоугольник', 100);
    await select(copyId);
    await property(1, 'Копия');
    await property(5, '140');
    await check(copyId, 'Копия', 140);
    await check(sourceId, 'Прямоугольник', 100);
  });
  await test.step('Дублировать оригинал в независимый элемент', async () => {
    await select(sourceId);
    duplicateId = await createCopy('Control+B');
    expect([sourceId, copyId]).not.toContain(duplicateId);
    await check(duplicateId, 'Прямоугольник', 100);
    await select(duplicateId);
    await property(1, 'Дубликат');
    await check(sourceId, 'Прямоугольник', 100);
    await check(copyId, 'Копия', 140);
  });
  let cutId = '';
  await test.step('Вырезать и вставить изменённую копию', async () => {
    await select(copyId);
    cutId = copyId;
    await copy('Control+X');
    await expect(element(cutId)).toBeHidden();
    const shapes = editor!.locator('#my_svg rect[desc]:not([os_remove="1"])');
    await expect(shapes).toHaveCount(2);
    await editor!.keyboard.press('Control+V');
    await expect(shapes).toHaveCount(3);
    const moved = editor!.locator('#my_svg rect[desc="Копия"]:not([os_remove="1"])');
    await expect(moved).toHaveCount(1);
    copyId = (await moved.getAttribute('id'))!;
    expect([sourceId, duplicateId]).not.toContain(copyId);
    await check(copyId, 'Копия', 140);
  });
  await test.step('Сохранить и перечитать три независимые фигуры', async () => {
    await saveMnemonicEditor(editor!);
    await editor!.close();
    editor = await openMnemonicEditor(page, name);
    await expect(editor.locator('#my_svg rect[desc]')).toHaveCount(3);
    await check(sourceId, 'Прямоугольник', 100);
    await check(copyId, 'Копия', 140);
    await check(duplicateId, 'Дубликат', 100);
    if (cutId !== copyId) await expect(element(cutId)).toHaveCount(0);
    await info.attach('Оригинал и копии', { body: JSON.stringify({ mnemonicId: id, sourceId, copyId, duplicateId, cutId,
      elements: await editor.locator('#my_svg rect[desc]').evaluateAll(nodes => nodes.map(node => ({ id: node.id, name: node.getAttribute('desc'), width: node.getAttribute('width'), height: node.getAttribute('height'), opacity: getComputedStyle(node).opacity }))) }), contentType: 'application/json' });
    const path = info.outputPath('Оригинал и копии.png');
    await editor.screenshot({ path });
    await info.attach('Оригинал и копии', { path, contentType: 'image/png' });
  });
});

test.describe('Библиотека', () => {
  test.use({ recoveryKinds: ['device', 'tag', 'mnemonic', 'menu_item'] });

  test('Копирование элемента библиотеки и замена привязки', { tag: ['@mnemonic', '@base', '@case-0179'] }, async ({ page, onCleanup }, info) => {
    test.setTimeout(300_000);
    const name = 'Схема';
    const device = 'Устройство';
    const tag = 'Уровень';
    let id = '';
    let deviceId = '';
    let tagId = '';
    let menuId = '';
    let initialTags: string[] = [];
    let editor: Page | undefined;
    let library: Page | undefined;
    onCleanup(async () => {
      if (editor && !editor.isClosed()) {
        if (info.status !== info.expectedStatus) {
          const path = info.outputPath('Копия библиотеки перед очисткой.png');
          await editor.screenshot({ path, timeout: 3000 });
          await info.attach('Копия библиотеки перед очисткой', { path, contentType: 'image/png' });
        }
        await editor.close();
      }
      if (library && !library.isClosed()) await library.close();
      await page.goto('/');
      await openProject(page, projectName);
      if (menuId) await deleteMenuLink(page, page.locator(`#panel_main2 #main .devices_tree_title[item_id="${menuId}"]`));
      if (id) {
        await page.locator('#panel_right [title="Мнемосхемы"]').click();
        await expect(page.locator(`#table_option tr[rec_id="${id}"]`)).toHaveCount(1);
        await deleteMnemonic(page, name);
        await expect(page.locator(`#table_option tr[rec_id="${id}"]`)).toHaveCount(0);
      }
      if (!deviceId) return;
      await openDeviceTree(page);
      await expect(page.locator(`.devices_tree_title[node_id="${deviceId}"]`)).toHaveText(device);
      await openDeviceTags(page, device);
      const current = await page.locator('#table_option tr[rec_id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('rec_id')!));
      expect(current.filter(value => ![...initialTags, tagId].includes(value)), 'Устройство не удаляется с неизвестными дочерними тегами').toEqual([]);
      if (tagId && current.includes(tagId)) await deleteTag(page, tag);
      await openDeviceTree(page);
      await openDeviceTags(page, device);
      await expect(page.locator(`#table_option tr[rec_id="${tagId}"]`)).toHaveCount(0);
      await deleteVirtualDevice(page, device);
      await openDeviceTree(page);
      await expect(page.locator(`.devices_tree_title[node_id="${deviceId}"]`)).toHaveCount(0);
    });
    await signIn(page);
    await ensureProject(page, projectName);
    await openProject(page, projectName);
    await test.step('Создать собственные тег и схему', async () => {
      await openDeviceTree(page);
      await ensureVirtualDevice(page, device, created => { deviceId = created; });
      await openDeviceTags(page, device);
      initialTags = await page.locator('#table_option tr[rec_id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('rec_id')!));
      const row = await ensureVirtualTag(page, { id: 2, name: tag, type: 'Float' });
      tagId = (await row.getAttribute('rec_id'))!;
      await expect(row.locator('td[id^="v"]')).toHaveText('0');
      await setTagValue(page, tag, 25);
      await ensureMnemonic(page, name, created => { id = created; });
      editor = await openMnemonicEditor(page, name);
    });
    const openLibrary = async () => {
      await editor!.locator('#btn_lib').click();
      const popup = editor!.waitForEvent('popup');
      await editor!.locator('#form_select_library .table_option_lib tr').filter({ hasText: 'Индикаторы' }).click();
      library = await popup;
      await expect(library.locator('#my_svg #g64m27')).toBeVisible();
    };
    const original = () => library!.locator('#my_svg #g64m27').evaluate(root => [root, ...root.querySelectorAll('*')].map(node => ({
      tag: node.tagName,
      attributes: Object.fromEntries([...node.attributes].filter(attr => !/^(?:on|cursor$|os_open_|os_point_rotate_)/.test(attr.name)).map(attr => [attr.name, attr.value]).sort(([a], [b]) => a.localeCompare(b))),
      text: node.children.length ? null : node.textContent,
    })));
    let originalHash = '';
    await test.step('Скопировать элемент из штатной библиотеки', async () => {
      await openLibrary();
      originalHash = createHash('sha256').update(JSON.stringify(await original())).digest('hex');
      await library!.locator('label[for="tree_elements_box_tab"]').click();
      await library!.locator('#div_tree_elements_box #tree_g64m27 span').click();
      await library!.keyboard.press('Control+C');
      await editor!.bringToFront();
      await editor!.locator('#canvas').click({ position: { x: 200, y: 120 } });
      await editor!.keyboard.press('Control+V');
      await expect(editor!.locator('#my_svg #g64m27')).toBeVisible();
      await expect(editor!.locator('#my_svg #g64m27')).toHaveCount(1);
      await library!.close();
      library = undefined;
      await expect(editor!.locator('#my_svg #rect32m27 #os_rule63m27')).toContainText('0.8*(100-#)');
    });
    await test.step('Заменить привязку копии и перечитать её', async () => {
      await selectTankLevelRect(editor!);
      const rule = editor!.locator('#div_tree_option_tags tr[row_id="os_rule63m27"]');
      await rule.locator('td.edit').click();
      await chooseTag(editor!, editor!.locator('#td_select_tag_tree_value'), device, tag);
      await editor!.locator('#edit_data_command_form .buttons #save').click();
      await expect(editor!.locator('#my_svg #os_rule63m27')).toHaveAttribute('os_tag_id', tagId);
      await saveMnemonicEditor(editor!);
      await editor!.close();
      editor = await openMnemonicEditor(page, name);
      await selectTankLevelRect(editor);
      await expect(editor.locator('#div_tree_option_tags tr[row_id="os_rule63m27"]')).toContainText(`${device}//${tag}`);
      await expect(editor.locator('#my_svg #os_rule63m27')).toHaveAttribute('os_tag_id', tagId);
      await expect(editor.locator('#my_svg #os_rule63m27')).toContainText('0.8*(100-#)');
    });
    await test.step('Убедиться, что исходный элемент библиотеки не изменился', async () => {
      await openLibrary();
      const currentHash = createHash('sha256').update(JSON.stringify(await original())).digest('hex');
      await info.attach('Исходник и привязка копии', { body: JSON.stringify({ mnemonicId: id, tagId, originalHash, currentHash }), contentType: 'application/json' });
      expect(currentHash).toBe(originalHash);
      await library!.close();
      library = undefined;
      await editor!.close();
      editor = undefined;
    });
    await test.step('Проверить привязку по двум значениям собственного тега', async () => {
      await ensureMenuLink(page, name, name, created => { menuId = created; });
      const samples: { value: number; height: string }[] = [];
      for (const [value, height] of [[25, '60'], [75, '20']] as const) {
        await openDeviceTree(page);
        await openDeviceTags(page, device);
        const row = page.locator(`#table_option tr[rec_id="${tagId}"]`);
        await expect(row.locator('td[id^="v"]')).toHaveText('25');
        await setTagValue(page, tag, value);
        const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/open_mnemonic/${id}/` && r.ok());
        await page.locator('#menu_main').getByText(name, { exact: true }).click();
        await (await loaded).finished();
        const rect = page.locator('#main > svg#my_svg #g64m27 #rect32m27');
        await expect(rect).toBeVisible();
        await expect(rect).toHaveAttribute('height', height);
        samples.push({ value, height: (await rect.getAttribute('height'))! });
      }
      await info.attach('Реакция копии на свой тег', { body: JSON.stringify({ mnemonicId: id, deviceId, tagId, samples }), contentType: 'application/json' });
      const path = info.outputPath('Индикатор собственного тега.png');
      await page.screenshot({ path });
      await info.attach('Индикатор собственного тега', { path, contentType: 'image/png' });
    });
  });
});

test('Группировка, перемещение и порядок элементов', { tag: ['@mnemonic', '@base', '@case-0178'] }, async ({ page, onCleanup }, info) => {
  test.setTimeout(300_000);
  const name = 'Схема';
  let id = '';
  let editor: Page | undefined;
  const ids: string[] = [];
  let groupId = '';
  let parentId = '';
  onCleanup(async () => {
    if (editor && !editor.isClosed()) {
      if (info.status !== info.expectedStatus) {
        const path = info.outputPath('Группа перед очисткой.png');
        await editor.screenshot({ path, timeout: 3000 });
        await info.attach('Группа перед очисткой', { path, contentType: 'image/png' });
      }
      await editor.close();
    }
    if (!id) return;
    await page.goto('/');
    await openProject(page, projectName);
    await page.locator('#panel_right [title="Мнемосхемы"]').click();
    await expect(page.locator(`#table_option tr[rec_id="${id}"]`)).toHaveCount(1);
    await deleteMnemonic(page, name);
    await expect(page.locator(`#table_option tr[rec_id="${id}"]`)).toHaveCount(0);
  });
  await signIn(page);
  await ensureProject(page, projectName);
  await openProject(page, projectName);
  await ensureMnemonic(page, name, created => { id = created; });
  editor = await openMnemonicEditor(page, name);
  const element = (elementId: string) => editor!.locator(`#my_svg [id="${elementId}"]`);
  // shortcut: SVG-преобразования без поворота; для CSS-преобразований и вращения нужна другая проверка геометрии.
  const position = (elementId: string) => element(elementId).evaluate((node, rootId) => {
    const box = (node as SVGGraphicsElement).getBBox();
    let matrix = new DOMMatrix();
    for (let current: Element | null = node; current instanceof SVGGraphicsElement && current.id !== rootId; current = current.parentElement) {
      let local = new DOMMatrix();
      for (let index = 0; index < current.transform.baseVal.numberOfItems; index++) local = local.multiply(current.transform.baseVal.getItem(index).matrix);
      matrix = local.multiply(matrix);
    }
    const start = new DOMPoint(box.x, box.y).matrixTransform(matrix);
    const end = new DOMPoint(box.x + box.width, box.y + box.height).matrixTransform(matrix);
    return { x: start.x, y: start.y, width: end.x - start.x, height: end.y - start.y };
  }, parentId);
  const select = async (elementId: string) => {
    await editor!.locator('label[for="tree_elements_box_tab"]').click();
    await editor!.locator(`#div_tree_elements_box #tree_${elementId} span`).click();
  };
  const groupCommand = async (elementId: string, command: string) => {
    const box = await element(elementId).boundingBox();
    expect(box).not.toBeNull();
    await editor!.mouse.click(box!.x + box!.width / 4, box!.y + box!.height / 4, { button: 'right' });
    const menu = editor!.locator('#menu_svg:visible');
    await expect(menu).toBeVisible();
    await menu.locator('#menu_group').hover();
    await expect(menu.locator(`#${command}`)).toBeVisible();
    await menu.locator(`#${command} > button`).click({ timeout: 5000 });
  };
  const locations = [{ x: 80, y: 80 }, { x: 120, y: 100 }, { x: 230, y: 170 }, { x: 260, y: 190 }];
  await test.step('Добавить четыре прямоугольника', async () => {
    for (const [index, location] of locations.entries()) {
      const rectangles = editor!.locator('#my_svg rect[id]');
      const before = await rectangles.evaluateAll(nodes => nodes.map(node => node.id));
      await editor!.locator('[title="Прямоугольник"]').click();
      const canvas = await editor!.locator('#canvas').boundingBox();
      expect(canvas).not.toBeNull();
      await editor!.mouse.move(canvas!.x + 100, canvas!.y + 320);
      await editor!.mouse.down();
      await editor!.mouse.move(canvas!.x + 180, canvas!.y + 370, { steps: 3 });
      await editor!.mouse.up();
      await expect(rectangles).toHaveCount(before.length + 1);
      const elementId = (await rectangles.evaluateAll(nodes => nodes.map(node => node.id))).find(value => !before.includes(value))!;
      expect(elementId).toBeTruthy();
      ids.push(elementId);
      if (!parentId) parentId = await element(elementId).evaluate(node => node.parentElement!.id);
      for (const [number, value] of [[1, `Прямоугольник ${index + 1}`], [3, location.x], [4, location.y], [5, 80], [6, 50]]) {
        const field = editor!.locator(`#table_option input[num_elem="${number}"]`);
        await field.fill(String(value));
        await field.press('Tab');
      }
      const actual = await position(elementId);
      expect(actual.x).toBeCloseTo(location.x, 2);
      expect(actual.y).toBeCloseTo(location.y, 2);
    }
  });
  expect(parentId).toBeTruthy();
  const controls = await Promise.all(ids.slice(2).map(position));
  await test.step('Сгруппировать две фигуры и переместить группу', async () => {
    await select(ids[0]);
    const box = await element(ids[1]).boundingBox();
    expect(box).not.toBeNull();
    await editor!.keyboard.down('Control');
    try { await editor!.mouse.click(box!.x + box!.width * 0.8, box!.y + box!.height * 0.8); }
    finally { await editor!.keyboard.up('Control'); }
    await groupCommand(ids[0], 'menu_create_group');
    groupId = await element(ids[0]).evaluate(node => node.parentElement!.id);
    expect(groupId).toBeTruthy();
    expect(groupId).not.toBe(parentId);
    for (const elementId of ids.slice(0, 2)) expect(await element(elementId).evaluate(node => node.parentElement!.id)).toBe(groupId);
    await select(groupId);
    await editor!.locator('label[for="element_box_tab"]').click();
    for (const [number, value] of [[3, 180], [4, 140]]) {
      const field = editor!.locator(`#table_option input[num_elem="${number}"]`);
      await expect(field).toBeVisible();
      await field.fill(String(value));
      await field.press('Tab');
    }
  });
  const checkPositions = async () => {
    for (const [index, elementId] of ids.entries()) {
      const actual = await position(elementId);
      const expected = index < 2 ? { x: locations[index].x + 100, y: locations[index].y + 60 } : controls[index - 2];
      expect(actual.x).toBeCloseTo(expected.x, 2);
      expect(actual.y).toBeCloseTo(expected.y, 2);
      expect(actual.width).toBeCloseTo(80, 2);
      expect(actual.height).toBeCloseTo(50, 2);
    }
  };
  await checkPositions();
  const order = () => element(parentId).evaluate((node, own) => [...node.children].map(child => child.id).filter(value => own.includes(value)), [groupId, ...ids.slice(2)]);
  await test.step('Изменить порядок группы четырьмя командами', async () => {
    await select(groupId);
    for (const [key, expected] of [
      ['Shift+End', [groupId, ids[2], ids[3]]],
      ['Shift+PageUp', [ids[2], groupId, ids[3]]],
      ['Shift+Home', [ids[2], ids[3], groupId]],
      ['Shift+PageDown', [ids[2], groupId, ids[3]]],
    ] as const) {
      await editor!.keyboard.press(key);
      await expect.poll(order).toEqual(expected);
    }
    await checkPositions();
  });
  await test.step('Сохранить группу и заново открыть редактор', async () => {
    await saveMnemonicEditor(editor!);
    await editor!.close();
    editor = await openMnemonicEditor(page, name);
    for (const elementId of ids.slice(0, 2)) expect(await element(elementId).evaluate(node => node.parentElement!.id)).toBe(groupId);
    await expect.poll(order).toEqual([ids[2], groupId, ids[3]]);
    await checkPositions();
    await info.attach('Сохранённая группа', { body: JSON.stringify({ mnemonicId: id, groupId, ids, order: await order(), positions: await Promise.all(ids.map(position)) }), contentType: 'application/json' });
  });
  await test.step('Разгруппировать и сохранить положение фигур', async () => {
    await select(groupId);
    await groupCommand(groupId, 'menu_free_group');
    for (const elementId of ids) expect(await element(elementId).evaluate(node => node.parentElement!.id)).toBe(parentId);
    await checkPositions();
    await saveMnemonicEditor(editor!);
    await editor!.close();
    editor = await openMnemonicEditor(page, name);
    for (const elementId of ids) expect(await element(elementId).evaluate(node => node.parentElement!.id)).toBe(parentId);
    await expect(element(groupId)).toHaveCount(0);
    await checkPositions();
    await info.attach('Разгруппированные фигуры', { body: JSON.stringify({ mnemonicId: id, ids, positions: await Promise.all(ids.map(position)) }), contentType: 'application/json' });
    const path = info.outputPath('Разгруппированные фигуры.png');
    await editor.screenshot({ path });
    await info.attach('Разгруппированные фигуры', { path, contentType: 'image/png' });
  });
});

test('Отмена и повтор создания, изменения и удаления элемента', { tag: ['@mnemonic', '@base', '@case-0177'] }, async ({ page, onCleanup }, info) => {
  const name = 'Схема';
  let id = '';
  let elementId = '';
  let editor: Page | undefined;
  onCleanup(async () => {
    if (editor && !editor.isClosed()) {
      if (info.status !== info.expectedStatus) {
        const path = info.outputPath('История изменений перед очисткой.png');
        await editor.screenshot({ path, timeout: 3000 });
        await info.attach('История изменений перед очисткой', { path, contentType: 'image/png' });
      }
      await editor.close();
    }
    if (!id) return;
    await page.goto('/');
    await openProject(page, projectName);
    await page.locator('#panel_right [title="Мнемосхемы"]').click();
    await expect(page.locator(`#table_option tr[rec_id="${id}"]`)).toHaveCount(1);
    await deleteMnemonic(page, name);
    await expect(page.locator(`#table_option tr[rec_id="${id}"]`)).toHaveCount(0);
  });
  await signIn(page);
  await ensureProject(page, projectName);
  await openProject(page, projectName);
  await ensureMnemonic(page, name, created => { id = created; });
  editor = await openMnemonicEditor(page, name);
  const element = () => editor!.locator(`#my_svg [id="${elementId}"]`);
  const history: { action: string; text: string | null; removed: string | null }[] = [];
  const record = async (action: string) => {
    history.push({ action, text: await element().textContent(), removed: await element().getAttribute('os_remove') });
  };
  await test.step('Отменить и повторить создание текста', async () => {
    const texts = editor!.locator('#my_svg text[id]');
    const before = await texts.evaluateAll(nodes => nodes.map(node => node.id));
    await editor!.locator('[title="Текст"]').click();
    await editor!.locator('#canvas').click({ position: { x: 200, y: 120 } });
    await expect(texts).toHaveCount(before.length + 1);
    elementId = (await texts.evaluateAll(nodes => nodes.map(node => node.id))).find(value => !before.includes(value))!;
    expect(elementId).toBeTruthy();
    await editor!.locator('#panel_top [title="Undo"]').click();
    await expect(element()).toBeHidden();
    await expect(element()).toHaveAttribute('os_remove', '1');
    await record('Отмена создания');
    await editor!.locator('#panel_top [title="Redo"]').click();
    await expect(element()).toBeVisible();
    expect(await element().getAttribute('os_remove')).not.toBe('1');
    await record('Повтор создания');
  });
  await test.step('Отменить и повторить изменение подписи', async () => {
    const initial = await element().textContent();
    await editor!.locator('label[for="tree_elements_box_tab"]').click();
    await editor!.locator(`#tree_${elementId} span`).click();
    await editor!.locator('label[for="element_box_tab"]').click();
    const caption = editor!.locator('#table_option input[num_elem="14"]');
    await expect(caption).toBeVisible();
    await caption.fill('Подпись');
    await caption.press('Tab');
    await expect(element()).toHaveText('Подпись');
    await editor!.locator('#panel_top [title="Undo"]').click();
    await expect(element()).toHaveText(initial!);
    await record('Отмена подписи');
    await editor!.locator('#panel_top [title="Redo"]').click();
    await expect(element()).toHaveText('Подпись');
    await record('Повтор подписи');
  });
  await test.step('Отменить и повторить удаление текста', async () => {
    await editor!.locator('label[for="tree_elements_box_tab"]').click();
    await editor!.locator(`#tree_${elementId} span`).click();
    await editor!.keyboard.press('Delete');
    await expect(element()).toHaveAttribute('os_remove', '1');
    await expect(element()).toBeHidden();
    await editor!.locator('#panel_top [title="Undo"]').click();
    await expect(element()).toBeVisible();
    await expect(element()).toHaveText('Подпись');
    expect(await element().getAttribute('os_remove')).not.toBe('1');
    await record('Отмена удаления');
    await editor!.locator('#panel_top [title="Redo"]').click();
    await expect(element()).toHaveAttribute('os_remove', '1');
    await expect(element()).toBeHidden();
    await record('Повтор удаления');
    await editor!.locator('#panel_top [title="Undo"]').click();
    await expect(element()).toBeVisible();
    expect(await element().getAttribute('os_remove')).not.toBe('1');
  });
  await test.step('Сохранить восстановленный текст и открыть новый редактор', async () => {
    await saveMnemonicEditor(editor!);
    await editor!.close();
    editor = await openMnemonicEditor(page, name);
    await expect(element()).toBeVisible();
    await expect(element()).toHaveText('Подпись');
    expect(await element().getAttribute('os_remove')).not.toBe('1');
    await info.attach('История изменений', { body: JSON.stringify({ mnemonicId: id, elementId, history }), contentType: 'application/json' });
    const path = info.outputPath('Восстановленный текст.png');
    await editor.screenshot({ path });
    await info.attach('Восстановленный текст', { path, contentType: 'image/png' });
  });
});
