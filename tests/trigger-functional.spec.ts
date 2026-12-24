import type { Locator, Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { prepareTrigger, openTriggerTags } from './helpers/trigger';
import { chooseTag, ensureVirtualTag, expectTagValueUnchanged, openDeviceTags, openDeviceTree, openProject, projectName, setTagValue, signInAsAdmin } from './helpers/scada';
import { deleteViewRow, openViewList, viewRow } from './helpers/view';
import { newRecoveryJournal, recoverResources } from './helpers/recovery';
import { requireOwned } from './helpers/owned';

test.use({ actionTimeout: 10_000, recoveryKinds: ['device', 'tag', 'link_tag_value'] });

test.beforeEach(async ({ page, browser, onCleanup }, info) => {
  onCleanup(async () => {
    try {
      if (info.status !== info.expectedStatus) {
        const path = info.outputPath('Триггер перед очисткой.png');
        await page.screenshot({ path, timeout: 3000 });
        await info.attach('Триггер перед очисткой', { path, contentType: 'image/png' });
      }
    } finally { await recoverResources(browser, newRecoveryJournal()); }
  });
  await signInAsAdmin(page);
  await openProject(page, projectName);
});

function value(page: Page, name: string) {
  return page.locator('#table_option tr[rec_id]').filter({ has: page.getByRole('cell', { name, exact: true }) }).locator('td[id^="v"]');
}

async function editRule(page: Page, id: string) {
  await openViewList(page, 'Триггеры');
  const row = page.locator(`#table_option tr[rec_id="${id}"]`);
  await requireOwned(page, row);
  await row.locator('td.edit').click();
  const form = page.locator('#form_edit_link_tag_value:visible');
  await expect(form).toBeVisible();
  return form;
}

async function saveRule(page: Page, form: Locator, id: string) {
  const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_link_tag_value/${id}/` && r.request().method() === 'POST');
  await form.locator('#form_ok').click();
  expect((await (await saved).json()).error).toBeFalsy();
  await expect(form).toBeHidden();
}

test('Новая формула триггера записывает только в новый приёмник', { tag: ['@trigger', '@trg05', '@base', '@case-0167'] }, async ({ page }) => {
  await prepareTrigger(page, 'Устройство', 'Триггер');
  const id = (await viewRow(page, 'Триггер').getAttribute('rec_id'))!;
  await openTriggerTags(page, 'Устройство');
  const first = value(page, 'Результат');
  const secondRow = await ensureVirtualTag(page, { id: 4, name: 'Результат 2', type: 'Float' });
  const secondId = (await secondRow.getAttribute('rec_id'))!;
  await expect(value(page, 'Результат 2')).toHaveText('0');
  await test.step('Подтвердить прежнюю формулу и приёмник', async () => {
    await setTagValue(page, 'Вход', 1);
    await expect(first).toHaveText('1');
    await setTagValue(page, 'Вход', 0);
    await setTagValue(page, 'Результат', 41);
  });
  await test.step('Сохранить новую формулу и приёмник', async () => {
    const form = await editRule(page, id);
    await chooseTag(page, form.locator('#dest_tag').locator('..'), 'Устройство', 'Результат 2');
    const picker = form.locator('#formula_out').locator('..');
    const box = await picker.boundingBox();
    if (!box) throw new Error('Редактор формулы не виден');
    await picker.click({ position: { x: box.width - 6, y: box.height / 2 } });
    const editor = page.locator('#form_edit_formula:visible');
    await editor.locator('.CodeMirror').click();
    await page.keyboard.press('Control+A');
    await page.keyboard.insertText('3+4');
    await editor.locator('#btn_set_formula_tag').click();
    await expect(form.locator('#formula_out')).toHaveValue('3+4');
    await saveRule(page, form, id);
    const fresh = await editRule(page, id);
    await expect(fresh.locator('#formula_out')).toHaveValue('3+4');
    await expect(fresh.locator('#dest_tag')).toHaveValue('Устройство//Результат 2');
    await fresh.locator('#form_cancel').click();
  });
  await test.step('Следующий переход меняет новый приёмник и сохраняет старый', async () => {
    await openDeviceTree(page);
    await openDeviceTags(page, 'Устройство');
    await expect(page.locator(`#table_option tr[rec_id="${secondId}"] td[id^="v"]`)).toHaveText('0');
    await expectTagValueUnchanged(value(page, 'Результат'), '41', async () => {
      await setTagValue(page, 'Вход', 1);
      await expect(value(page, 'Результат 2')).toHaveText('7');
    });
  });
});

test('Удалённый триггер больше не записывает значение', { tag: ['@trigger', '@trg08', '@base', '@case-0168'] }, async ({ page }) => {
  await prepareTrigger(page, 'Устройство', 'Триггер');
  const id = (await viewRow(page, 'Триггер').getAttribute('rec_id'))!;
  const dest = await openTriggerTags(page, 'Устройство');
  await setTagValue(page, 'Вход', 1);
  await expect(dest).toHaveText('1');
  await setTagValue(page, 'Вход', 0);
  await openViewList(page, 'Триггеры');
  await deleteViewRow(page, page.locator(`#table_option tr[rec_id="${id}"]`), 'Удалить триггер');
  await openViewList(page, 'Триггеры');
  await expect(page.locator(`#table_option tr[rec_id="${id}"]`)).toHaveCount(0);
  await openDeviceTree(page);
  await openDeviceTags(page, 'Устройство');
  const destId = (await value(page, 'Результат').locator('..').getAttribute('rec_id'))!;
  const current = () => page.evaluate(id => {
    const values = (window as unknown as { os: { tags: { values: Record<string, unknown> } } }).os.tags.values;
    return { received: Object.prototype.hasOwnProperty.call(values, 'tag_id_' + id), value: values['tag_id_' + id] };
  }, destId);
  await expect.poll(async () => (await current()).received, { message: 'Получен первый снимок значения по WebSocket после открытия списка' }).toBe(true);
  await expect(value(page, 'Результат')).toHaveText('1');
  await setTagValue(page, 'Результат', 9);
  await expectTagValueUnchanged(value(page, 'Результат'), '9', async () => {
    await setTagValue(page, 'Вход', 1);
    await setTagValue(page, 'Вход', 0);
    await setTagValue(page, 'Вход', 2);
  });
});

test('Регистрация событий включается для своего триггера', { tag: ['@trigger', '@trg09', '@base', '@case-0169'] }, async ({ page }, info) => {
  test.setTimeout(300_000);
  await prepareTrigger(page, 'Устройство', 'Триггер');
  const id = (await viewRow(page, 'Триггер').getAttribute('rec_id'))!;
  const events = page.locator(`#table_events tr[link_id="${id}"][event_id]`);
  const eventIds = () => events.evaluateAll(rows => rows.map(row => row.getAttribute('event_id')!));
  const evidence: unknown[] = [];
  for (const [enabled, input] of [[false, 1], [true, 2], [false, 3]] as const) await test.step(`События ${enabled ? 'включены' : 'выключены'}`, async () => {
    const form = await editRule(page, id);
    if (await form.locator('#to_event').isChecked() !== enabled) await form.locator('#to_event').locator('..').locator('span').click();
    await saveRule(page, form, id);
    const fresh = await editRule(page, id);
    await expect(fresh.locator('#to_event')).toBeChecked({ checked: enabled });
    await fresh.locator('#form_cancel').click();
    await openDeviceTree(page);
    await openDeviceTags(page, 'Устройство');
    await expect(value(page, 'Вход')).toHaveText('0');
    await setTagValue(page, 'Результат', 0);
    const before = await eventIds();
    await setTagValue(page, 'Вход', input);
    await expect(value(page, 'Результат')).toHaveText('1');
    if (enabled) {
      await expect.poll(async () => (await eventIds()).filter(eventId => !before.includes(eventId))).toHaveLength(1);
      await expect(events.filter({ hasText: 'Триггер' })).toHaveCount(1);
    }
    // shortcut: отсутствие лишних событий наблюдается 2 с, серверный SLA неизвестен.
    await page.waitForTimeout(2000);
    const added = (await eventIds()).filter(eventId => !before.includes(eventId));
    expect(added).toHaveLength(enabled ? 1 : 0);
    evidence.push({ enabled, input, eventIds: added, text: enabled ? await events.innerText() : '' });
    await setTagValue(page, 'Вход', 0);
  });
  await info.attach('События собственного триггера', { body: JSON.stringify({ linkId: id, evidence }), contentType: 'application/json' });
});

test('Несколько условий триггера объединяются через или', { tag: ['@trigger', '@trg07', '@base', '@case-0170'] }, async ({ page }, info) => {
  test.setTimeout(300_000);
  await prepareTrigger(page, 'Устройство', 'Триггер');
  const id = (await viewRow(page, 'Триггер').getAttribute('rec_id'))!;
  const settings = await editRule(page, id);
  const controls = await settings.locator('input,select').evaluateAll(nodes => nodes.map(node => ({ id: node.id, type: node.getAttribute('type') })));
  await info.attach('Поля настройки триггера', { body: JSON.stringify({ linkId: id, controls }), contentType: 'application/json' });
  await settings.locator('#form_cancel').click();
  const editConditions = async () => {
    await openViewList(page, 'Триггеры');
    await page.locator(`#table_option tr[rec_id="${id}"] td.alarm`).click();
    const form = page.locator('#form_edit_if_alarm:visible');
    await expect(form).toBeVisible();
    return form;
  };
  const form = await editConditions();
  await form.locator('.buttons .btn_add').filter({ hasText: 'Добавить' }).click();
  const rows = form.locator('.fields .div_tr');
  await expect(rows).toHaveCount(2);
  await rows.nth(0).locator('select').selectOption('less');
  await rows.nth(0).locator('input').fill('0');
  await rows.nth(1).locator('select').selectOption('more');
  await rows.nth(1).locator('input').fill('10');
  const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_if_link_tag_value/${id}/`);
  await form.locator('#form_ok').click();
  expect((await (await saved).json()).error).toBeFalsy();
  const fresh = await editConditions();
  await expect(fresh.locator('.fields .div_tr')).toHaveCount(2);
  for (const [index, operator, value] of [[0, 'less', '0'], [1, 'more', '10']] as const) {
    await expect(fresh.locator('.fields .div_tr').nth(index).locator('select')).toHaveValue(operator);
    await expect(fresh.locator('.fields .div_tr').nth(index).locator('input')).toHaveValue(value);
  }
  await fresh.locator('#form_cancel').click();
  const dest = await openTriggerTags(page, 'Устройство');
  for (const [input, fires] of [[-1, true], [0, false], [10, false], [11, true], [0, false]] as const) await test.step(`Вход ${input}: ${fires ? 'запись' : 'без записи'}`, async () => {
    await setTagValue(page, 'Результат', 0);
    if (fires) {
      await setTagValue(page, 'Вход', input);
      await expect(dest).toHaveText('1');
    } else await expectTagValueUnchanged(dest, '0', () => setTagValue(page, 'Вход', input));
  });
});
