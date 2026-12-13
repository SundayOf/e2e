import type { Page } from '@playwright/test';
import { expect, test as base } from './test';
import { chooseTag, deleteTag, deleteVirtualDevice, ensureProject, ensureVirtualDevice, ensureVirtualTag, openDeviceTags, openDeviceTree, openProject, projectName, setTagValue, signIn } from './scada';
import { deleteMnemonic, ensureMnemonic, openMnemonicEditor } from './mnemonic';
import { deleteMenuLink, ensureMenuLink } from './menu';

export { expect } from './test';

type Scene = {
  id: string;
  deviceId: string;
  name: string;
  device: string;
  tags: { id: string; name: string }[];
  editor: Page;
  writer: Page;
  openEditor(): Promise<Page>;
  openView(): Promise<void>;
  write(index: number, value: number): Promise<void>;
};

export const test = base.extend<{ scene: Scene }>({
  scene: async ({ page, onCleanup }, use, info) => {
    const name = 'Схема';
    const device = 'Устройство';
    const tags: Scene['tags'] = [];
    let id = '';
    let menuId = '';
    let deviceId = '';
    let initialTags: string[] = [];
    let writer: Page | undefined;
    const openList = async () => {
      const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/edit_mnemonics/' && r.ok());
      await page.locator('#panel_right [title="Мнемосхемы"]').click();
      await (await loaded).finished();
    };
    onCleanup(async () => {
      if (info.status !== info.expectedStatus) {
        for (const [index, tab] of page.context().pages().filter(tab => tab !== writer && !tab.isClosed()).entries()) {
          try {
            const path = info.outputPath(`Схема перед очисткой ${index + 1}.png`);
            await tab.screenshot({ path, timeout: 2000 });
            await info.attach(`Схема перед очисткой ${index + 1}`, { path, contentType: 'image/png' });
          } catch { /* Снимок не должен блокировать удаление собственных ресурсов. */ }
        }
      }
      for (const tab of page.context().pages()) if (tab !== page && !tab.isClosed()) await tab.close();
      if (!id && !deviceId && !menuId) return;
      await page.goto('/');
      await openProject(page, projectName);
      if (menuId) await deleteMenuLink(page, page.locator(`#panel_main2 #main .devices_tree_title[item_id="${menuId}"]`));
      if (id) {
        await openList();
        const row = page.locator(`#table_option tr[rec_id="${id}"]`);
        if (await row.count()) {
          await expect(row.getByRole('cell', { name, exact: true })).toBeVisible();
          await deleteMnemonic(page, name);
        }
        await openList();
        await expect(row).toHaveCount(0);
      }
      if (!deviceId) return;
      await openDeviceTree(page);
      await expect(page.locator(`.devices_tree_title[node_id="${deviceId}"]`)).toHaveText(device);
      await openDeviceTags(page, device);
      const current = await page.locator('#table_option tr[rec_id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('rec_id')!));
      expect(current.filter(value => ![...initialTags, ...tags.map(tag => tag.id)].includes(value)), 'Устройство не удаляется с неизвестными тегами').toEqual([]);
      for (const tag of tags) if (current.includes(tag.id)) {
        await expect(page.locator(`#table_option tr[rec_id="${tag.id}"]`)).toBeVisible();
        await deleteTag(page, tag.name);
      }
      await openDeviceTree(page);
      await openDeviceTags(page, device);
      await expect.poll(() => page.locator('#table_option tr[rec_id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('rec_id')!).sort())).toEqual([...initialTags].sort());
      await deleteVirtualDevice(page, device);
      await openDeviceTree(page);
      await expect(page.locator(`.devices_tree_title[node_id="${deviceId}"]`)).toHaveCount(0);
    });
    await signIn(page);
    await ensureProject(page, projectName);
    await openProject(page, projectName);
    await openDeviceTree(page);
    await ensureVirtualDevice(page, device, created => { deviceId = created; });
    await openDeviceTags(page, device);
    initialTags = await page.locator('#table_option tr[rec_id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('rec_id')!));
    for (const [index, tagName] of ['Тег', 'Тег 2'].entries()) {
      const row = await ensureVirtualTag(page, { id: index + 2, name: tagName, type: 'Float' });
      tags.push({ id: (await row.getAttribute('rec_id'))!, name: tagName });
      await expect(row.locator('td[id^="v"]')).toHaveText('0');
    }
    await ensureMnemonic(page, name, created => { id = created; });
    await ensureMenuLink(page, name, name, created => { menuId = created; });
    await openList();
    const editor = await openMnemonicEditor(page, name);
    writer = await page.context().newPage();
    await writer.goto('/');
    await openProject(writer, projectName);
    await openDeviceTree(writer);
    await openDeviceTags(writer, device);
    for (const tag of tags) await expect(writer.locator(`#table_option tr[rec_id="${tag.id}"] td[id^="v"]`)).toHaveText('0');
    const scene: Scene = {
      id, deviceId, name, device, tags, editor, writer,
      async openEditor() {
        if (!scene.editor.isClosed()) await scene.editor.close();
        await openList();
        scene.editor = await openMnemonicEditor(page, name);
        return scene.editor;
      },
      async openView() {
        const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/open_mnemonic/${id}/`);
        await page.locator('#menu_main').getByText(name, { exact: true }).click();
        const response = await loaded;
        expect(response.ok()).toBe(true);
        await response.finished();
        await expect(page.locator('#main > svg#my_svg')).toBeVisible();
        await page.bringToFront();
      },
      async write(index, value) {
        const tag = tags[index];
        await openDeviceTree(writer!);
        await openDeviceTags(writer!, device);
        await expect(writer!.locator(`#table_option tr[rec_id="${tag.id}"] td[id^="v"]`)).not.toHaveText('');
        const saved = writer!.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === `/set_value_tag/${tag.id}/`);
        await setTagValue(writer!, tag.name, value);
        expect((await saved).ok()).toBe(true);
        await page.bringToFront();
      },
    };
    await use(scene);
  },
});

export async function addMnemonicElement(editor: Page, type: 'text' | 'rect') {
  const elements = editor.locator(`#my_svg ${type}[id]`);
  const before = await elements.evaluateAll(nodes => nodes.map(node => node.id));
  await editor.locator(`[title="${type === 'text' ? 'Текст' : 'Прямоугольник'}"]`).click();
  if (type === 'text') await editor.locator('#canvas').click({ position: { x: 200, y: 120 } });
  else {
    const canvas = await editor.locator('#canvas').boundingBox();
    expect(canvas).not.toBeNull();
    await editor.mouse.move(canvas!.x + 250, canvas!.y + 230);
    await editor.mouse.down();
    await editor.mouse.move(canvas!.x + 400, canvas!.y + 310, { steps: 3 });
    await editor.mouse.up();
  }
  await expect(elements).toHaveCount(before.length + 1);
  const id = (await elements.evaluateAll(nodes => nodes.map(node => node.id))).find(value => !before.includes(value))!;
  expect(id).toBeTruthy();
  await editor.locator('label[for="element_box_tab"]').click();
  return id;
}

export async function openMnemonicAction(editor: Page, id: string) {
  await editor.locator('label[for="tree_elements_box_tab"]').click();
  await editor.locator(`#div_tree_elements_box #tree_${id} > span`).click();
  const panel = editor.locator('#div_tree_option_tags');
  await expect(panel.locator(`#tree_${id}`)).toBeVisible();
  const collapsed = panel.locator(`#tree_${id} > .btn_tree_plus`);
  if (await collapsed.isVisible()) await collapsed.click();
  await panel.locator(`#tree_os_event_element_${id} a[onclick^="os.editor.events.action.edit"]`).click();
  const form = editor.locator('#edit_event_element:visible');
  await expect(form).toBeVisible();
  return form;
}

export async function addMnemonicRule(scene: Scene, elementId: string, tagIndex: number,
  properties: { height?: string; text?: string; fill?: string },
  condition?: { operator: 'equal' | 'less' | 'less_equal' | 'more' | 'more_equal' | 'not_equal'; value: number | string }) {
  const editor = scene.editor;
  const element = editor.locator(`#my_svg [id="${elementId}"]`);
  const before = await element.locator('os_rule[id]').evaluateAll(nodes => nodes.map(node => node.id));
  await editor.locator('label[for="tree_elements_box_tab"]').click();
  await editor.locator(`#div_tree_elements_box #tree_${elementId} > span`).click();
  const rules = element.locator('os_rules[id]');
  await expect(rules).toHaveCount(1);
  const rulesId = (await rules.getAttribute('id'))!;
  const panel = editor.locator('#div_tree_option_tags');
  for (const id of [elementId, rulesId]) {
    await expect(panel.locator(`#tree_${id}`)).toBeVisible();
    const collapsed = panel.locator(`#tree_${id} > .btn_tree_plus`);
    if (await collapsed.isVisible()) await collapsed.click();
  }
  await panel.locator(`#children_${rulesId} .btn_add[onclick^="os.editor.events.cmd.edit"]`).click();
  const form = editor.locator('#edit_data_command_form:visible');
  await expect(form).toBeVisible();
  await chooseTag(editor, form.locator('#td_select_tag_tree_value'), scene.device, scene.tags[tagIndex].name);
  if (condition) {
    await form.locator('#edit_ifs_td').click();
    const conditions = editor.locator('#edit_ifs:visible');
    await conditions.locator('#add').click();
    await conditions.locator('#table_option_ifs select').selectOption(condition.operator);
    await conditions.locator('#table_option_ifs input').fill(String(condition.value));
    await conditions.locator('#form_ok').click();
  }
  for (const [name, value] of Object.entries(properties)) {
    const number = name === 'height' ? 36 : name === 'text' ? 48 : 47;
    const field = form.locator(`input[num_elem="${number}"]`);
    await field.locator('xpath=ancestor::tr[1]').locator('td').first().locator('input[type="checkbox"]').check();
    if (name === 'fill') {
      await form.locator(`td[num_elem="${number}"]`).click();
      const colors = editor.locator('#color_dialog:visible');
      await colors.locator('input.Hex').fill('');
      await colors.locator('input.Hex').pressSequentially(value.replace(/^#/, ''));
      await colors.locator('input.Hex').press('Tab');
      await colors.locator('#buttons_clr').getByText('Ок', { exact: true }).click();
      await expect(colors).toBeHidden();
    } else {
      await field.fill(value);
      await field.press('Tab');
    }
  }
  await form.locator('.buttons #save').click();
  await expect(form).toBeHidden();
  await expect(element.locator('os_rule[id]')).toHaveCount(before.length + 1);
  const created = (await element.locator('os_rule[id]').evaluateAll(nodes => nodes.map(node => node.id))).filter(id => !before.includes(id));
  expect(created).toHaveLength(1);
  await expect(element.locator(`os_rule[id="${created[0]}"]`)).toHaveAttribute('os_tag_id', scene.tags[tagIndex].id);
  return created[0];
}
