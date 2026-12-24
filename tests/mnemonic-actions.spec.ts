import { addMnemonicElement, addMnemonicRule, openMnemonicAction, expect, test } from './helpers/mnemonic-scene';
import { saveMnemonicEditor } from './helpers/mnemonic';
import { bootstrapData } from './helpers/bootstrap-data';
import { chooseTag, closeMessage, deleteTag, ensureVirtualTag, isAdminRun, openDeviceTags, openDeviceTree, openProject, projectName, signIn, signInAsAdmin } from './helpers/scada';

test.use({ actionTimeout: 10_000, recoveryKinds: ['device', 'tag', 'mnemonic', 'menu_item'] });

test('Удалённый тег не подменяется одноимённым в схеме', { tag: ['@mnemonic', '@base', '@case-0187'] }, async ({ page, scene }, info) => {
  test.setTimeout(300_000);
  const source = { ...scene.tags[0] };
  const button = await addMnemonicElement(scene.editor, 'rect');
  const texts: string[] = [];
  await test.step('Связать текст и запись с исходным тегом', async () => {
    const form = await openMnemonicAction(scene.editor, button);
    expect(await chooseTag(scene.editor, form.locator('#field_ee_select_tag td.select_tag_tree'), scene.device, source.name)).toBe(source.id);
    const rows = form.locator('#table_option_event_element > tbody > tr');
    await rows.filter({ hasText: 'Установить значение кнопкой мыши' }).locator('input[type="radio"]').check();
    const down = rows.filter({ hasText: 'При нажатии' }).filter({ has: scene.editor.locator('input[type="text"]') });
    await down.locator('input[type="checkbox"]').check();
    await down.locator('input[type="text"]').fill('11');
    await rows.filter({ hasText: 'При отпускании' }).locator('input[type="checkbox"]').uncheck();
    await form.locator('#form_ok').click();
    await expect(form).toBeHidden();
    for (const [index, label] of ['Значение: #', 'Контроль: #'].entries()) {
      const id = await addMnemonicElement(scene.editor, 'text');
      texts.push(id);
      const position = scene.editor.locator('#table_option input[num_elem="4"]');
      await position.fill(String(100 + index * 60));
      await position.press('Tab');
      await addMnemonicRule(scene, id, index, { text: label });
    }
    await saveMnemonicEditor(scene.editor);
  });
  const binding = () => scene.editor.locator(`#my_svg [id="${button}"]`).evaluate(node => ({ tagId: node.getAttribute('os_tag_id'), down: node.getAttribute('os_const_value_tag_mousedown') }));
  const readText = (index: number) => page.locator(`#main > svg#my_svg [id="${texts[index]}"]`).evaluate(node => [...node.childNodes].filter(child => child.nodeType === Node.TEXT_NODE).map(child => child.textContent).join('').trim());
  const value = (id: string) => scene.writer.locator(`#table_option tr[rec_id="${id}"] td[id^="v"]`);
  const savedAction = { tagId: source.id, down: '11' };
  await test.step('Подтвердить привязки и запись до удаления', async () => {
    await scene.openEditor();
    expect(await binding()).toEqual(savedAction);
    await expect(scene.editor.locator(`#my_svg [id="${texts[0]}"] os_rule`)).toHaveAttribute('os_tag_id', source.id);
    await scene.editor.close();
    await scene.openView();
    await expect.poll(() => readText(0)).toBe('Значение: 0');
    await page.locator(`#main > svg#my_svg [id="${button}"]`).click();
    await expect(value(source.id)).toHaveText('11');
    await expect.poll(() => readText(0)).toBe('Значение: 11');
    await scene.write(0, 21);
    await expect.poll(() => readText(0)).toBe('Значение: 21');
  });
  await test.step('Удалить исходный тег и перечитать схему', async () => {
    await openDeviceTree(scene.writer);
    await openDeviceTags(scene.writer, scene.device);
    await expect(scene.writer.locator(`#table_option tr[rec_id="${source.id}"]`)).toBeVisible();
    await deleteTag(scene.writer, source.name);
    await openDeviceTree(scene.writer);
    await openDeviceTags(scene.writer, scene.device);
    await expect(scene.writer.locator(`#table_option tr[rec_id="${source.id}"]`)).toHaveCount(0);
    await scene.openView();
    await expect(page.locator(`#main > svg#my_svg [id="${texts[0]}"]`)).toBeVisible();
    await scene.write(1, 3);
    await expect.poll(() => readText(1)).toBe('Контроль: 3');
  });
  await test.step('Создать одноимённый тег с новым ID и сохранить прежние привязки', async () => {
    const row = await ensureVirtualTag(scene.writer, { id: 2, name: source.name, type: 'Float' });
    const replacement = { id: (await row.getAttribute('rec_id'))!, name: source.name };
    scene.tags.push(replacement);
    expect(replacement.id).not.toBe(source.id);
    await expect(value(replacement.id)).toHaveText('0');
    await scene.write(2, 7);
    await scene.openEditor();
    expect(await binding()).toEqual(savedAction);
    await expect(scene.editor.locator(`#my_svg [id="${texts[0]}"] os_rule`)).toHaveAttribute('os_tag_id', source.id);
    await scene.editor.close();
    await scene.openView();
  });
  const replacement = scene.tags[2];
  const wrongWrites: string[] = [];
  const observeWrite = (request: import('@playwright/test').Request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === `/set_value_tag/${replacement.id}/`) wrongWrites.push(request.url());
  };
  page.on('request', observeWrite);
  try {
    await test.step('Проверить живую схему без подмены источника', async () => {
      for (const [next, control] of [[7, 3], [9, 5]]) {
        await scene.write(2, next);
        await scene.write(1, control);
        await expect.poll(() => readText(1)).toBe(`Контроль: ${control}`);
        expect(await readText(0)).not.toBe(`Значение: ${next}`);
      }
    });
    await test.step('Нажать прежнюю кнопку и свежо перечитать теги', async () => {
      await page.locator(`#main > svg#my_svg [id="${button}"]`).click();
      // shortcut: окно 1 с проверяет отсутствие поздней записи, это не SLA сервера.
      await page.waitForTimeout(1000);
      await expect(value(replacement.id)).toHaveText('9');
      await expect(value(scene.tags[1].id)).toHaveText('5');
      expect(wrongWrites).toEqual([]);
      await openDeviceTree(scene.writer);
      await openDeviceTags(scene.writer, scene.device);
      await expect(value(replacement.id)).toHaveText('9');
      await expect(value(scene.tags[1].id)).toHaveText('5');
      await expect(scene.writer.locator(`#table_option tr[rec_id="${source.id}"]`)).toHaveCount(0);
    });
    await info.attach('Привязки после удаления тега', { body: JSON.stringify({ mnemonicId: scene.id, source, replacement, action: savedAction, wrongWrites }), contentType: 'application/json' });
  } finally { page.off('request', observeWrite); }
});

test('Карусель и список записывают выбранные значения в свои теги', { tag: ['@mnemonic', '@base', '@case-0186'] }, async ({ page, scene }, info) => {
  test.setTimeout(300_000);
  const choices = [{ name: 'Два', value: '2' }, { name: 'Пять', value: '5' }, { name: 'Девять', value: '9' }];
  const buttons: string[] = [];
  const texts: string[] = [];
  const openChoices = async () => {
    const cell = scene.editor.locator('#edit_event_element:visible #input_list_values').locator('xpath=parent::td');
    const box = await cell.boundingBox();
    expect(box).not.toBeNull();
    await cell.click({ position: { x: box!.width - 6, y: box!.height / 2 } });
    const list = scene.editor.locator('#edit_list_values:visible');
    await expect(list).toBeVisible();
    return list;
  };
  await test.step('Настроить карусель и всплывающий список с подписями', async () => {
    for (let index = 0; index < 2; index++) {
      buttons.push(await addMnemonicElement(scene.editor, 'rect'));
      for (const [number, value] of [[3, 80 + index * 300], [4, 100], [5, 180], [6, 80]]) {
        const field = scene.editor.locator(`#table_option input[num_elem="${number}"]`);
        await field.fill(String(value));
        await field.press('Tab');
      }
      const form = await openMnemonicAction(scene.editor, buttons[index]);
      expect(await chooseTag(scene.editor, form.locator('#field_ee_select_tag td.select_tag_tree'), scene.device, scene.tags[index].name)).toBe(scene.tags[index].id);
      await form.locator('#table_option_event_element > tbody > tr').filter({ hasText: 'Список значений' }).locator('input[type="radio"]').check();
      const list = await openChoices();
      await list.locator(index === 0 ? '#type_list_values' : '#type_combobox_values').check();
      for (const choice of choices) {
        await list.locator('#add').click();
        const row = list.locator('#table_list_values tr').last();
        await row.locator('input').nth(0).fill(choice.name);
        await row.locator('input').nth(1).fill(choice.value);
      }
      await list.locator('#save').click();
      await expect(list).toBeHidden();
      await form.locator('#form_ok').click();
      texts.push(await addMnemonicElement(scene.editor, 'text'));
      for (const [number, value] of [[3, 100 + index * 300], [4, 220]]) {
        const field = scene.editor.locator(`#table_option input[num_elem="${number}"]`);
        await field.fill(String(value));
        await field.press('Tab');
      }
      await addMnemonicRule(scene, texts[index], index, { text: '#' });
    }
    await saveMnemonicEditor(scene.editor);
  });
  await test.step('Перечитать оба сохранённых режима, подписи и значения', async () => {
    for (let index = 0; index < 2; index++) {
      await scene.openEditor();
      const form = await openMnemonicAction(scene.editor, buttons[index]);
      const list = await openChoices();
      await expect(form.locator('#event_element_edit_tag')).toHaveValue(`${scene.device}//${scene.tags[index].name}`);
      await expect(list.locator(index === 0 ? '#type_list_values' : '#type_combobox_values')).toBeChecked();
      const rows = list.locator('#table_list_values tr').filter({ has: scene.editor.locator('input') });
      await expect(rows).toHaveCount(3);
      for (const [row, choice] of choices.entries()) {
        await expect(rows.nth(row).locator('input').nth(0)).toHaveValue(choice.name);
        await expect(rows.nth(row).locator('input').nth(1)).toHaveValue(choice.value);
      }
    }
    await scene.editor.close();
    await scene.openView();
  });
  const source = (index: number) => scene.writer.locator(`#table_option tr[rec_id="${scene.tags[index].id}"] td[id^="v"]`);
  const button = (index: number) => page.locator(`#main > svg#my_svg [id="${buttons[index]}"]`);
  const check = async (first: string, second: string) => {
    for (const [index, value] of [first, second].entries()) {
      await expect(source(index)).toHaveText(value);
      // shortcut: одноуровневая подпись; многострочные tspan проверяются отдельно.
      await expect.poll(() => page.locator(`#main > svg#my_svg [id="${texts[index]}"]`).evaluate(node => [...node.childNodes].filter(child => child.nodeType === Node.TEXT_NODE).map(child => child.textContent).join('').trim())).toBe(value);
    }
  };
  const samples: unknown[] = [];
  await check('0', '0');
  await test.step('Пройти карусель и вернуться к первому значению', async () => {
    for (const value of ['2', '5', '9', '2']) {
      await button(0).click();
      await check(value, '0');
      samples.push({ phase: 'carousel', values: [value, '0'] });
    }
  });
  const popup = page.locator('#combobox_set_values:visible');
  await test.step('Выбрать подписанные значения, отменить промежуточный выбор', async () => {
    await button(1).click();
    await expect(popup.locator('#table_list_values td')).toHaveText(choices.map(choice => choice.name));
    await popup.getByText('Девять', { exact: true }).click();
    await expect(popup).toBeHidden();
    await check('2', '9');
    await button(1).click();
    await popup.locator('.close_form').click();
    await expect(popup).toBeHidden();
    // shortcut: окно 1 с не является SLA; поздние записи требуют отдельного наблюдения.
    await page.waitForTimeout(1000);
    await check('2', '9');
    samples.push({ phase: 'cancel', values: ['2', '9'] });
    await button(1).click();
    await popup.getByText('Пять', { exact: true }).click();
    await expect(popup).toBeHidden();
    await check('2', '5');
    samples.push({ phase: 'selected', values: ['2', '5'] });
    await openDeviceTree(scene.writer);
    await openDeviceTags(scene.writer, scene.device);
    await check('2', '5');
  });
  await info.attach('Карусель и выбор из списка', { body: JSON.stringify({ mnemonicId: scene.id, buttons, texts, tags: scene.tags, choices, samples }), contentType: 'application/json' });
  const path = info.outputPath('Выбранные значения.png');
  await page.screenshot({ path });
  await info.attach('Выбранные значения', { path, contentType: 'image/png' });
});

test('Нажатие и отпускание записывают тег, значение видно другому пользователю', { tag: ['@mnemonic', '@base', '@case-0184'] }, async ({ page, browser, scene, onCleanup }, info) => {
  test.setTimeout(300_000);
  const id = await addMnemonicElement(scene.editor, 'rect');
  await test.step('Настроить запись собственного тега', async () => {
    const form = await openMnemonicAction(scene.editor, id);
    const selected = await chooseTag(scene.editor, form.locator('#field_ee_select_tag td.select_tag_tree'), scene.device, scene.tags[0].name);
    expect(selected).toBe(scene.tags[0].id);
    const rows = form.locator('#table_option_event_element > tbody > tr');
    await rows.filter({ hasText: 'Установить значение кнопкой мыши' }).locator('input[type="radio"]').check();
    const down = rows.filter({ hasText: 'При нажатии' }).filter({ has: scene.editor.locator('input[type="text"]') });
    await down.locator('input[type="checkbox"]').check();
    await down.locator('input[type="text"]').fill('1');
    const up = rows.filter({ hasText: 'При отпускании' });
    await up.locator('input[type="checkbox"]').check();
    await up.locator('input[type="text"]').nth(0).fill('0');
    await up.locator('input[type="text"]').nth(1).fill('0');
    await form.locator('#form_ok').click();
    await expect(form).toBeHidden();
    await saveMnemonicEditor(scene.editor);
  });
  await test.step('Перечитать сохранённый режим и значения', async () => {
    await scene.openEditor();
    const form = await openMnemonicAction(scene.editor, id);
    await expect(form.locator('#event_element_edit_tag')).toHaveValue(`${scene.device}//${scene.tags[0].name}`);
    const rows = form.locator('#table_option_event_element > tbody > tr');
    await expect(rows.filter({ hasText: 'Установить значение кнопкой мыши' }).locator('input[type="radio"]')).toBeChecked();
    await expect(rows.filter({ hasText: 'При нажатии' }).locator('input[type="text"]')).toHaveValue('1');
    const up = rows.filter({ hasText: 'При отпускании' });
    await expect(up.locator('input[type="text"]').nth(0)).toHaveValue('0');
    expect(Number(await up.locator('input[type="text"]').nth(1).inputValue())).toBe(0);
    await form.locator('#form_cancel').click();
    await scene.editor.close();
  });
  const readerContext = await browser.newContext({ baseURL: bootstrapData.baseURL, ignoreHTTPSErrors: true });
  onCleanup(async () => { await readerContext.close(); });
  const reader = await readerContext.newPage();
  if (isAdminRun()) await signIn(reader, { login: bootstrapData.login, password: bootstrapData.password });
  else await signInAsAdmin(reader);
  await openProject(reader, projectName);
  await openDeviceTree(reader);
  await openDeviceTags(reader, scene.device);
  const observed = reader.locator(`#table_option tr[rec_id="${scene.tags[0].id}"] td[id^="v"]`);
  const control = reader.locator(`#table_option tr[rec_id="${scene.tags[1].id}"] td[id^="v"]`);
  await expect(observed).toHaveText('0');
  await expect(control).toHaveText('0');
  await scene.openView();
  const button = page.locator(`#main > svg#my_svg [id="${id}"]`);
  await expect(button).toBeVisible();
  const samples: { phase: string; value: string }[] = [];
  await test.step('Записать единицу при нажатии и ноль при отпускании', async () => {
    const box = await button.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    try {
      await page.mouse.down();
      await expect(observed).toHaveText('1');
      await expect(control).toHaveText('0');
      samples.push({ phase: 'down', value: (await observed.textContent())!.trim() });
    } finally { await page.mouse.up(); }
    await expect(observed).toHaveText('0');
    await expect(control).toHaveText('0');
    samples.push({ phase: 'up', value: (await observed.textContent())!.trim() });
  });
  await test.step('Подтвердить итог свежим чтением другого аккаунта', async () => {
    await openDeviceTree(reader);
    await openDeviceTags(reader, scene.device);
    await expect(observed).toHaveText('0');
    await expect(control).toHaveText('0');
  });
  await info.attach('Запись и чтение другим аккаунтом', { body: JSON.stringify({ mnemonicId: scene.id, elementId: id, tags: scene.tags,
    readerRole: isAdminRun() ? 'user' : 'admin', samples }), contentType: 'application/json' });
  const path = info.outputPath('Значение после отпускания.png');
  await reader.screenshot({ path });
  await info.attach('Значение после отпускания', { path, contentType: 'image/png' });
});

test('Ручной ввод соблюдает границы, шаг и подтверждение записи', { tag: ['@mnemonic', '@base', '@case-0185'] }, async ({ page, scene }, info) => {
  test.setTimeout(300_000);
  const id = await addMnemonicElement(scene.editor, 'rect');
  await test.step('Настроить ручной ввод и подтверждение', async () => {
    const form = await openMnemonicAction(scene.editor, id);
    expect(await chooseTag(scene.editor, form.locator('#field_ee_select_tag td.select_tag_tree'), scene.device, scene.tags[0].name)).toBe(scene.tags[0].id);
    const rows = form.locator('#table_option_event_element > tbody > tr');
    await rows.filter({ hasText: 'Ручной ввод' }).locator('input[type="radio"]').check();
    for (const [label, value] of [['Мин. значение', '0'], ['Макс. значение', '10'], ['Шаг', '2']]) {
      const row = rows.filter({ hasText: label });
      await row.locator('input[type="checkbox"]').check();
      await row.locator('input[type="text"]').fill(value);
    }
    await rows.filter({ hasText: 'Подтверждение изменения' }).locator('input[type="checkbox"]').check();
    for (const [label, value] of [[/^\s*Заголовок:?\s*$/, 'Запись'], [/^\s*[CС]ообщение:?\s*$/, 'Изменить значение?']] as const) {
      const row = rows.filter({ hasText: label });
      await row.locator('input[type="checkbox"]').check();
      await row.locator('input[type="text"]').fill(value);
    }
    await form.locator('#form_ok').click();
    await expect(form).toBeHidden();
    await saveMnemonicEditor(scene.editor);
  });
  await test.step('Перечитать сохранённые ограничения и шаг', async () => {
    await scene.openEditor();
    const form = await openMnemonicAction(scene.editor, id);
    const rows = form.locator('#table_option_event_element > tbody > tr');
    await expect(form.locator('#event_element_edit_tag')).toHaveValue(`${scene.device}//${scene.tags[0].name}`);
    await expect(rows.filter({ hasText: 'Ручной ввод' }).locator('input[type="radio"]')).toBeChecked();
    for (const [label, value] of [['Мин. значение', '0'], ['Макс. значение', '10'], ['Шаг', '2']]) {
      const row = rows.filter({ hasText: label });
      await expect(row.locator('input[type="checkbox"]')).toBeChecked();
      await expect(row.locator('input[type="text"]')).toHaveValue(value);
    }
    await expect(rows.filter({ hasText: 'Подтверждение изменения' }).locator('input[type="checkbox"]')).toBeChecked();
    await form.locator('#form_cancel').click();
    await scene.editor.close();
    await scene.openView();
  });
  const source = scene.writer.locator(`#table_option tr[rec_id="${scene.tags[0].id}"] td[id^="v"]`);
  const control = scene.writer.locator(`#table_option tr[rec_id="${scene.tags[1].id}"] td[id^="v"]`);
  const button = page.locator(`#main > svg#my_svg [id="${id}"]`);
  const form = page.locator('#form_edit:visible');
  const confirmation = page.locator('#my_confirm:visible');
  const samples: unknown[] = [];
  const unchanged = async (value: string) => {
    // shortcut: окно 1 с не является SLA; при требованиях к поздней записи расширить наблюдение.
    await page.waitForTimeout(1000);
    await expect(source).toHaveText(value);
    await expect(control).toHaveText('0');
  };
  const expectConfirmation = async () => {
    await expect(confirmation).toBeVisible();
    await expect(confirmation).toContainText('Запись');
    await expect(confirmation).toContainText('Изменить значение?');
  };
  await test.step('Шаг меняет предварительное значение, отмена не пишет тег', async () => {
    await button.click();
    await expect(form.locator('#value_tag')).toBeVisible();
    await form.locator('#value_tag').fill('0');
    for (const [selector, value] of [['#value_tag_plus', '2'], ['#value_tag_plus', '4'], ['#value_tag_minus', '2']]) {
      await form.locator(selector).click();
      await expect(form.locator('#value_tag')).toHaveValue(value);
    }
    await expect(source).toHaveText('0');
    await form.locator('#btn_set_form_value_tag').click();
    await expectConfirmation();
    await expect(source).toHaveText('0');
    await confirmation.locator('#btn_cancel_confirm').click();
    await expect(confirmation).toBeHidden();
    await unchanged('0');
    samples.push({ phase: 'cancel', preview: 2, actual: Number(await source.textContent()) });
  });
  await test.step('Отклонить значения вне заданных границ', async () => {
    await button.click();
    for (const value of ['-1', '11']) {
      await form.locator('#value_tag').fill(value);
      await form.locator('#btn_set_form_value_tag').click();
      await expect(page.locator('#div_msg.msg_error:visible')).toContainText('[0..10]');
      await closeMessage(page);
      await expect(form).toBeVisible();
      await unchanged('0');
      samples.push({ phase: 'rejected', input: value, actual: Number(await source.textContent()) });
    }
  });
  await test.step('Подтвердить запись обеих границ', async () => {
    for (const value of ['10', '0']) {
      if (!await form.isVisible()) await button.click();
      await form.locator('#value_tag').fill(value);
      await form.locator('#btn_set_form_value_tag').click();
      await expectConfirmation();
      if (value === '10') {
        const path = info.outputPath('Подтверждение записи.png');
        await page.screenshot({ path });
        await info.attach('Подтверждение записи', { path, contentType: 'image/png' });
      }
      await confirmation.locator('#btn_ok_confirm').click();
      await expect(confirmation).toBeHidden();
      await expect(source).toHaveText(value);
      await expect(control).toHaveText('0');
      samples.push({ phase: 'confirmed', input: value, actual: Number(await source.textContent()) });
    }
    await openDeviceTree(scene.writer);
    await openDeviceTags(scene.writer, scene.device);
    await expect(source).toHaveText('0');
    await expect(control).toHaveText('0');
  });
  await info.attach('Ручной ввод и реальные значения', { body: JSON.stringify({ mnemonicId: scene.id, elementId: id, tags: scene.tags, min: 0, max: 10, step: 2, samples }), contentType: 'application/json' });
});
