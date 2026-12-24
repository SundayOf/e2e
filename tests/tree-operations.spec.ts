import { expect, test } from './helpers/test';
import { newRecoveryJournal, recoverResources } from './helpers/recovery';
import { chooseTag, closeMessage, ensureAlarmThreshold, ensureTagAlarm, openDeviceTree, openProject, openTagAlarms, openTrendConfig, openTrendList, projectName, setTagValue, signIn, waitForIdle } from './helpers/scada';
import { saveOwned } from './helpers/owned';
import { addTreeNode, addTreeTag, deleteTreeNode, editTreeDevice, expandTreeGroup, openTreeTags, toggleTreeCheckbox, treeMenu, treeNode } from './helpers/tree';
import { expectDeviceUpdating } from './helpers/device-health';

test.use({ actionTimeout: 10_000, recoveryKinds: ['device_group', 'device', 'tag', 'alarm', 'main_trend', 'section_trend', 'trend'] });
test.beforeEach(async ({ page, browser, onCleanup }, info) => {
  test.setTimeout(300_000); onCleanup(async () => {
    if (info.status !== info.expectedStatus) {
      const path = info.outputPath('Дерево перед очисткой.png');
      await page.screenshot({ path, timeout: 3000 }).then(() => info.attach('Дерево перед очисткой', { path, contentType: 'image/png' })).catch(() => {});
    }
    await recoverResources(browser, newRecoveryJournal());
  });
  await signIn(page); await openProject(page, projectName); await openDeviceTree(page);
  for (const name of ['Группа', 'Вторая группа', 'Устройство', 'Второе устройство']) await expect(page.locator('#panel_main2 #main .devices_tree_title').and(page.getByText(name, { exact: true })), `Имя «${name}» занято`).toHaveCount(0);
});

test('Перенос группы сохраняет вложенное устройство и тег', { tag: ['@tree', '@base', '@case-0197'] }, async ({ page }, info) => {
  const group = await addTreeNode(page, 'group', 'Группа'); const other = await addTreeNode(page, 'group', 'Вторая группа');
  const device = await addTreeNode(page, 'device', 'Устройство', group); const tag = await addTreeTag(page, device);
  await test.step('Перенести группу перетаскиванием', async () => {
    await openDeviceTree(page); await treeNode(page, group).dragTo(treeNode(page, other)); await expect(page.locator(`#panel_main2 #main #children_${other} #tree_${group}`)).toBeAttached(); await waitForIdle(page); await openDeviceTree(page); await expandTreeGroup(page, other); await expandTreeGroup(page, group);
    await expect(page.locator(`#panel_main2 #main #children_${other} > #tree_${group}`)).toBeVisible(); await expect(page.locator(`#panel_main2 #main #children_${group} > #tree_${device}`)).toBeVisible();
    await openTreeTags(page, device); await expect(page.locator(`#table_option tr[rec_id="${tag}"] td[id^="v"]`)).toHaveText('7');
  });
  await test.step('Вернуть группу в корень через выбор раздела', async () => {
    await openDeviceTree(page); await expandTreeGroup(page, other); const menu = await treeMenu(page, group); await menu.locator('#item_edit_node_devices > button').click();
    const form = page.locator('#form_edit_device_group'); await expect(form).toBeVisible(); await page.locator('#fade').click({ position: { x: 5, y: 5 } });
    const select = form.locator('.select_tag_tree'), box = await select.boundingBox(); expect(box).not.toBeNull();
    await select.click({ position: { x: box!.width - 6, y: box!.height / 2 } }); const picker = page.locator('#form_select_data_nodes'); await expect(picker).toBeVisible();
    await picker.locator('#tree_0 > #node_0').click(); await picker.locator('#form_ok').click(); await expect(picker).toBeHidden(); await expect(form.locator('#parent_id')).toHaveValue('/');
    const saved = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === `/save_device_group/${group}/`);
    await form.locator('#form_ok').click(); const response = await saved; expect(JSON.parse(response.request().postData()!)).toMatchObject({ parent_id: '/' }); expect((await response.json()).error).toBeFalsy();
    await openDeviceTree(page); await expect.soft(page.locator(`#panel_main2 #main #children_${other} #tree_${group}`)).toHaveCount(0); await expandTreeGroup(page, group);
    const path = info.outputPath('Группа после выбора Root.png'); await page.screenshot({ path }); await info.attach('Группа после выбора Root', { path, contentType: 'image/png' });
    const freshMenu = await treeMenu(page, group); await freshMenu.locator('#item_edit_node_devices > button').click();
    const freshParent = await form.locator('#parent_id').inputValue(); await page.locator('#fade').click({ position: { x: 5, y: 5 } }); await form.locator('#form_cancel').click();
    await info.attach('Родитель группы', { body: JSON.stringify({ group, other, sent: '/', freshParent }), contentType: 'application/json' });
    await expect(page.locator(`#panel_main2 #main #children_${group} > #tree_${device}`)).toBeVisible(); await openTreeTags(page, device);
    await expect(page.locator(`#table_option tr[rec_id="${tag}"] td[id^="v"]`)).toHaveText('7');
  });
});

test('Удаление группы переносит детей или удаляет их по выбору', { tag: ['@tree', '@base', '@case-0198'] }, async ({ page }) => {
  const group = await addTreeNode(page, 'group', 'Группа'); const device = await addTreeNode(page, 'device', 'Устройство', group); const tag = await addTreeTag(page, device);
  await test.step('Удалить группу с сохранением устройства', async () => {
    await openDeviceTree(page); const root = await treeNode(page, group).evaluate(node => node.parentElement!.parentElement!.id);
    await deleteTreeNode(page, group, false); await openDeviceTree(page); await expect(treeNode(page, group)).toHaveCount(0); await expect(treeNode(page, device)).toBeVisible();
    expect(await treeNode(page, device).evaluate(node => node.parentElement!.parentElement!.id)).toBe(root);
    await openTreeTags(page, device); await expect(page.locator(`#table_option tr[rec_id="${tag}"] td[id^="v"]`)).toHaveText('7');
  });
  await test.step('Удалить вторую группу вместе с устройством', async () => {
    await openDeviceTree(page); const second = await addTreeNode(page, 'group', 'Вторая группа'); const child = await addTreeNode(page, 'device', 'Второе устройство', second); const childTag = await addTreeTag(page, child);
    await openDeviceTree(page); await deleteTreeNode(page, second, true); await openDeviceTree(page);
    for (const id of [second, child]) await expect(treeNode(page, id)).toHaveCount(0); await expect(treeNode(page, device)).toBeVisible();
    const response = await page.request.get(`/edit_tags/${child}/?project_id=${new URL(page.url()).searchParams.get('project_id')}`);
    expect([403, 404]).toContain(response.status());
    await openTreeTags(page, device); await expect(page.locator(`#table_option tr[rec_id="${tag}"] td[id^="v"]`)).toHaveText('7'); expect(childTag).not.toBe(tag);
  });
});

test('Выключение устройства останавливает обновления, включение возобновляет', { tag: ['@tree', '@base', '@case-0199'] }, async ({ page }) => {
  const device = await addTreeNode(page, 'device', 'Устройство'); const tag = await addTreeTag(page, device);
  await openDeviceTree(page); await editTreeDevice(page, device, async () => { await toggleTreeCheckbox(page, '#form_edit_device_hub #enabled', false); });
  await openDeviceTree(page); await treeNode(page, device).click(); const updated = page.locator(`#param_device #last_update_device_${device}`); await expect(updated).toBeVisible();
  await test.step('Проверить сохранённое отключение и отсутствие обновлений', async () => {
    const menu = await treeMenu(page, device); await menu.locator('#item_edit_node_devices > button').click(); const form = page.locator('#form_edit_device_hub');
    await expect(form.locator('#enabled')).not.toBeChecked(); await page.locator('#fade').click({ position: { x: 5, y: 5 } }); await form.locator('#form_cancel').click();
    await treeNode(page, device).click(); const before = (await updated.innerText()).trim();
    const end = Date.now() + 3000; while (Date.now() < end) { expect((await updated.innerText()).trim()).toBe(before); await page.waitForTimeout(250); }
  });
  await editTreeDevice(page, device, async () => { await toggleTreeCheckbox(page, '#form_edit_device_hub #enabled', true); });
  await openDeviceTree(page); await expectDeviceUpdating(page, treeNode(page, device)); await openTreeTags(page, device);
  await expect(page.locator(`#table_option tr[rec_id="${tag}"] td[id^="v"]`)).toHaveText('7');
});

test('Имена устройств уникальны в пределах раздела', { tag: ['@tree', '@base', '@case-0201'] }, async ({ page }) => {
  const first = await addTreeNode(page, 'group', 'Группа'); const second = await addTreeNode(page, 'group', 'Вторая группа');
  const devices: { id: string; tag: string; parent: string; value: string }[] = [];
  await test.step('Отклонить одинаковое имя в одном разделе', async () => {
    const id = await addTreeNode(page, 'device', 'Устройство', first); const tag = await addTreeTag(page, id); await setTagValue(page, 'Тег', 10); devices.push({ id, tag, parent: first, value: '10' });
    await openDeviceTree(page); const before = await page.locator('#panel_main2 #main .devices_tree_title[node_id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('node_id')).sort());
    const menu = await treeMenu(page, first); await menu.locator('#add_node > button').hover(); await menu.locator('#item_add_device > button').click();
    const form = page.locator('#form_edit_device_hub'); await expect(form).toBeVisible(); await page.locator('#fade').click({ position: { x: 5, y: 5 } });
    await form.locator('#title').fill('Устройство'); await form.locator('#mode_select_device').selectOption({ label: 'Virtual' });
    const rejected = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/save_device//');
    await form.locator('#form_ok').click(); expect((await (await rejected).json()).error).toContain('Такое название уже есть на этом уровне');
    await expect(form).toBeVisible(); await closeMessage(page); await form.locator('#form_cancel').click(); await openDeviceTree(page);
    expect(await page.locator('#panel_main2 #main .devices_tree_title[node_id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('node_id')).sort())).toEqual(before);
  });
  await test.step('Разрешить одинаковое имя в другом разделе', async () => {
    await openDeviceTree(page); const id = await addTreeNode(page, 'device', 'Устройство', second); const tag = await addTreeTag(page, id);
    await setTagValue(page, 'Тег', 20); devices.push({ id, tag, parent: second, value: '20' });
    expect(new Set(devices.map(device => device.id)).size).toBe(2); expect(new Set(devices.map(device => device.tag)).size).toBe(2);
  });
  await test.step('Перечитать каждый узел по ID и проверить собственное значение', async () => {
    for (const device of devices) {
      await openDeviceTree(page); await expandTreeGroup(page, device.parent);
      await expect(page.locator(`#panel_main2 #main #children_${device.parent} > #tree_${device.id} > .devices_tree_title`)).toHaveText('Устройство');
      await openTreeTags(page, device.id); await expect(page.locator(`#table_option tr[rec_id="${device.tag}"] td[id^="v"]`)).toHaveText(device.value);
    }
  });
});

test('Удаление устройства удаляет выбранные связи аварии и тренда', { tag: ['@tree', '@base', '@case-0202'] }, async ({ page }, info) => {
  await expect(page.locator('#panel_main2 #main .devices_tree_title').and(page.getByText('Авария', { exact: true }))).toHaveCount(0);
  const device = await addTreeNode(page, 'device', 'Устройство'); const tag = await addTreeTag(page, device);
  await openTagAlarms(page, 'Тег'); const alarm = await ensureTagAlarm(page, 'Авария'); const alarmId = (await alarm.getAttribute('rec_id'))!;
  await ensureAlarmThreshold(page, 'Авария', 'more', '100'); await page.locator('#form_edit_alarms_from_tag #form_cancel').click();
  await openTrendList(page); await expect(page.locator('#table_option').getByRole('cell', { name: 'Тренд', exact: true })).toHaveCount(0);
  await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click(); const form = page.locator('#form_edit_main_trend'); await form.locator('#name').fill('Тренд');
  const trendId = await saveOwned(page, '/save_main_trend/', 'main_trend_id', () => form.locator('#form_ok').click());
  await openTrendConfig(page, 'Тренд'); await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить секцию' }).click();
  await page.locator('#form_edit_section_trend #name').fill('Секция'); await page.locator('#form_edit_section_trend #form_ok').click();
  const section = page.locator('#panel_main2 [id^="table_section_id_"]'); await expect(section).toHaveCount(1);
  await section.locator('th .btn_add[onclick*="os.trends.edit"]').click(); const lineForm = page.locator('#form_edit_trend');
  await chooseTag(page, lineForm.locator('.select_tag_tree'), 'Устройство', 'Тег'); await lineForm.locator('#title').fill('Тег'); await lineForm.locator('#form_ok').click();
  const line = section.locator('tr[rec_id]'); await expect(line).toHaveCount(1); const lineId = (await line.getAttribute('rec_id'))!;
  await openDeviceTree(page); const alarmNode = page.locator('#panel_main2 #main .devices_tree_title').and(page.getByText('Авария', { exact: true })); await expect(alarmNode).toHaveCount(1); const alarmNodeId = (await alarmNode.getAttribute('node_id'))!;
  await test.step('Удалить устройство вместе с выбранными зависимостями', async () => {
    await openDeviceTree(page); const menu = await treeMenu(page, device); await menu.locator('#item_delete_node_devices > button').click();
    const confirm = page.locator('#confirm_delete_nodes'); await expect(confirm).toBeVisible();
    await info.attach('Параметры удаления', { body: await confirm.innerText(), contentType: 'text/plain' });
    await toggleTreeCheckbox(page, '#confirm_delete_nodes #delete_alarms_tags', true);
    const removed = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/delete_device/');
    await confirm.locator('.buttons .btn_add').click(); const response = await removed; expect(JSON.parse(response.request().postData()!)).toMatchObject({ delete_alarms_tags: 1 }); expect((await response.json()).error).toBeFalsy();
    await openDeviceTree(page); await expect(treeNode(page, device)).toHaveCount(0); await expect.soft(treeNode(page, alarmNodeId)).toHaveCount(0);
    const path = info.outputPath('Дерево после удаления устройства.png'); await page.screenshot({ path }); await info.attach('Дерево после удаления устройства', { path, contentType: 'image/png' });
    const alarms = page.waitForResponse(r => r.ok() && new URL(r.url()).pathname === '/edit_alarms/'); await page.locator('#panel_right [title="Аварии"]').click(); await (await alarms).finished();
    await expect(page.locator(`#table_option tr[rec_id="${alarmId}"]`)).toHaveCount(0);
    await openTrendConfig(page, 'Тренд');
    await info.attach('График после удаления', { body: JSON.stringify(await section.locator('tr[rec_id]').evaluateAll(nodes => nodes.map(node => ({ id: node.getAttribute('rec_id'), text: node.textContent })))), contentType: 'application/json' });
    await expect.soft(section.locator(`tr[rec_id="${lineId}"]`)).toHaveCount(0);
  });
  await test.step('Создать устройство с прежним именем без восстановления старых связей', async () => {
    await openDeviceTree(page); const replacement = await addTreeNode(page, 'device', 'Устройство'); const replacementTag = await addTreeTag(page, replacement);
    expect(replacement).not.toBe(device); expect(replacementTag).not.toBe(tag); await setTagValue(page, 'Тег', 9);
    await openDeviceTree(page); await page.locator('#panel_right [title="Аварии"]').click(); await expect(page.locator(`#table_option tr[rec_id="${alarmId}"]`)).toHaveCount(0);
    await openTrendConfig(page, 'Тренд'); await expect.soft(section.locator('tr[rec_id]')).toHaveCount(0);
    await info.attach('Удалённые и новые ID', { body: JSON.stringify({ device, tag, alarmId, alarmNodeId, trendId, lineId, replacement, replacementTag }), contentType: 'application/json' });
  });
});
