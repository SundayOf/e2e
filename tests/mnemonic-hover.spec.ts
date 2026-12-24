import type { Request } from '@playwright/test';
import { addMnemonicElement, openMnemonicAction, expect, test } from './helpers/mnemonic-scene';
import { saveMnemonicEditor } from './helpers/mnemonic';
import { openDeviceTags, openDeviceTree } from './helpers/scada';

test.use({ actionTimeout: 10_000, recoveryKinds: ['device', 'tag', 'mnemonic', 'menu_item'] });

test('Стиль элемента меняется при наведении и нажатии без записи в теги', {
  tag: ['@base', '@mnemonic', '@case-0208'],
}, async ({ page, scene }, info) => {
  test.setTimeout(300_000);
  const id = await addMnemonicElement(scene.editor, 'rect');
  for (const [number, value] of [[3, 250], [4, 230], [5, 150], [6, 80]]) {
    const field = scene.editor.locator(`#table_option input[num_elem="${number}"]`);
    await field.fill(String(value));
    await field.press('Tab');
  }
  const original = await scene.editor.locator(`#my_svg [id="${id}"]`).evaluate(node => ({
    fill: getComputedStyle(node).fill, opacity: getComputedStyle(node).opacity, height: node.getAttribute('height'),
  }));
  expect(original.height).toBe('80');
  await test.step('Настроить заливку при наведении и прозрачность при нажатии', async () => {
    const form = await openMnemonicAction(scene.editor, id);
    await expect(form.locator('#edit_event_tag_default')).toBeChecked();
    await expect(form.locator('#edit_event_open_default')).toBeChecked();
    for (const state of ['hover', 'click']) {
      const link = form.locator(`a[onclick="os.editor.events.action.style.edit('${state}');"]`);
      await link.locator('xpath=ancestor::tr[1]').locator('input[type="checkbox"]').check();
      await link.click();
      const styles = scene.editor.locator('#edit_data_command_form:visible');
      await expect(styles).toBeVisible();
      const field = styles.locator(`input[num_elem="${state === 'hover' ? 42 : 35}"]`);
      await field.locator('xpath=ancestor::tr[1]').locator('td').first().locator('input[type="checkbox"]').check();
      if (state === 'hover') {
        await styles.locator('td[num_elem="42"]').click();
        const colors = scene.editor.locator('#color_dialog:visible');
        await colors.locator('input.Hex').fill('');
        await colors.locator('input.Hex').pressSequentially('008000');
        await colors.locator('input.Hex').press('Tab');
        await colors.locator('#buttons_clr').getByText('Ок', { exact: true }).click();
      } else {
        await field.fill('0.4');
        await field.press('Tab');
      }
      await styles.locator('.buttons #save').click();
      await expect(styles).toBeHidden();
    }
    await form.locator('#form_ok').click();
    await expect(form).toBeHidden();
    await saveMnemonicEditor(scene.editor);
  });
  const saved = await scene.editor.locator(`#my_svg [id="${id}"]`).evaluate(node =>
    Object.fromEntries([...node.attributes].filter(a => /style|hover|click/.test(a.name)).map(a => [a.name, a.value])));
  await scene.openEditor();
  expect(await scene.editor.locator(`#my_svg [id="${id}"]`).evaluate(node =>
    Object.fromEntries([...node.attributes].filter(a => /style|hover|click/.test(a.name)).map(a => [a.name, a.value])))).toEqual(saved);
  await scene.editor.close();
  await scene.write(0, 7);
  await scene.write(1, 9);
  await scene.openView();
  const shape = page.locator(`#main > svg#my_svg [id="${id}"]`);
  const writes: string[] = [];
  const observe = (request: Request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/set_value_tag/')) writes.push(new URL(request.url()).pathname);
  };
  page.context().on('request', observe);
  const samples: unknown[] = [];
  const check = async (fill: string, opacity: string, soft = false) => {
    const verify = soft ? expect.soft : expect;
    await verify(shape).toHaveCSS('fill', fill);
    await verify(shape).toHaveCSS('opacity', opacity);
    await verify(shape).toHaveAttribute('height', '80');
    await verify.poll(() => shape.evaluate(n => (n as SVGGraphicsElement).getBBox().height)).toBe(80);
    samples.push({ expected: { fill, opacity, height: 80 }, actual: await shape.evaluate(n => ({
      fill: getComputedStyle(n).fill, opacity: getComputedStyle(n).opacity,
      height: n.getAttribute('height'), hovered: n.matches(':hover'),
    })) });
  };
  try {
    await page.mouse.move(10, 10);
    await check(original.fill, original.opacity);
    for (let cycle = 0; cycle < 2; cycle++) await test.step('Навести, нажать, отпустить и убрать указатель', async () => {
      await shape.hover();
      await check('rgb(0, 128, 0)', original.opacity);
      await page.mouse.down();
      try { await check('rgb(0, 128, 0)', '0.4'); }
      finally { await page.mouse.up(); }
      await check('rgb(0, 128, 0)', original.opacity);
      await page.mouse.move(10, 10);
      await check(original.fill, original.opacity);
    });
    await test.step('Отпустить мышь снаружи элемента', async () => {
      await shape.hover();
      await page.mouse.down();
      try {
        await check('rgb(0, 128, 0)', '0.4');
        await page.mouse.move(10, 10);
      } finally { await page.mouse.up(); }
      await expect.poll(() => shape.evaluate(n => n.matches(':hover'))).toBe(false);
      await check(original.fill, original.opacity, true);
    });
    // shortcut: окно 1 с ловит позднюю запись интерфейса; это не SLA сервера.
    await page.waitForTimeout(1000);
    await openDeviceTree(scene.writer);
    await openDeviceTags(scene.writer, scene.device);
    for (const [index, value] of [7, 9].entries()) await expect(scene.writer.locator(`#table_option tr[rec_id="${scene.tags[index].id}"] td[id^="v"]`)).toHaveText(String(value));
    expect(writes, 'Настройка вида не записывает значения тегов').toEqual([]);
    await info.attach('Состояния элемента', { body: JSON.stringify({ id, original, saved, samples, writes }), contentType: 'application/json' });
    if (info.errors.length) {
      const path = info.outputPath('Стиль после отпускания снаружи.png');
      await page.screenshot({ path });
      await info.attach('Стиль после отпускания снаружи', { path, contentType: 'image/png' });
    }
  } finally { page.context().off('request', observe); }
});
