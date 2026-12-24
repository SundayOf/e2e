import { expect, test } from './helpers/test';
import { ensureVirtualTag, openDeviceTree, openProject, projectName, setTagValue, signIn, signOut } from './helpers/scada';
import { addTreeNode, openTreeTags } from './helpers/tree';

test.use({ recoveryKinds: ['device', 'tag'] });

test('Неопределённое значение тега сохраняется и заменяется числом', {
  tag: ['@base', '@tags', '@case-0206'],
}, async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);
  await openProject(page, projectName);
  await openDeviceTree(page);
  await expect(page.locator('.devices_tree_title').filter({ hasText: /^Устройство$/ }), 'Занятое устройство не изменяем').toHaveCount(0);
  const device = await addTreeNode(page, 'device', 'Устройство');
  await openTreeTags(page, device);
  const tag = await ensureVirtualTag(page, { id: 2, name: 'Тег', type: 'Float' });
  const control = await ensureVirtualTag(page, { id: 3, name: 'Контроль', type: 'Float' });
  const id = (await tag.getAttribute('rec_id'))!;
  const controlId = (await control.getAttribute('rec_id'))!;
  const value = page.locator(`#table_option tr[rec_id="${id}"] td[id^="v"]`);
  const controlValue = page.locator(`#table_option tr[rec_id="${controlId}"] td[id^="v"]`);
  await expect(value).toHaveText('0');
  await expect(controlValue).toHaveText('0');
  await setTagValue(page, 'Тег', 7);
  await setTagValue(page, 'Контроль', 9);

  await test.step('Записать Null вместо числа и перечитать список', async () => {
    await value.click();
    const form = page.locator('#form_edit');
    await form.locator('#value_tag').fill('');
    const written = page.waitForResponse(r => new URL(r.url()).pathname.startsWith('/set_value_tag/') && r.request().method() === 'POST');
    await form.locator('#btn_set_form_value_tag').click();
    const response = await written;
    expect(response.ok()).toBe(true);
    await expect(form).toHaveCount(0);
    await expect(value).toHaveText('Null');
    await openDeviceTree(page);
    await openTreeTags(page, device);
    await expect(value).toHaveText('Null');
    await expect(controlValue).toHaveText('9');
  });

  await test.step('Войти заново и заменить Null нулём и отрицательным числом', async () => {
    await signOut(page);
    await signIn(page);
    await openProject(page, projectName);
    await openDeviceTree(page);
    await openTreeTags(page, device);
    await expect(value).toHaveText('Null');
    await expect(controlValue).toHaveText('9');
    for (const number of [0, -2.5]) {
      await setTagValue(page, 'Тег', number);
      await openDeviceTree(page);
      await openTreeTags(page, device);
      await expect(value).toHaveText(String(number));
      await expect(controlValue).toHaveText('9');
    }
  });
});
