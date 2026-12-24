import type { BrowserContext, Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { bootstrapData } from './helpers/bootstrap-data';
import { ensureMnemonic, openMnemonicEditor, saveMnemonicEditor } from './helpers/mnemonic';
import { addMnemonicElement } from './helpers/mnemonic-scene';
import { rememberCreated, requireOwned } from './helpers/owned';
import { setPermissionRights } from './helpers/permissions';
import { newRecoveryJournal, recoverResources } from './helpers/recovery';
import { openProject, projectName, signIn, signInAsAdmin, waitForIdle } from './helpers/scada';

test.use({ isolatedUser: true, actionTimeout: 10_000, recoveryKinds: ['mnemonic'] });

test('Групповые операции изменяют только выбранные схемы', { tag: ['@mnemonic', '@base', '@case-0215'] }, async ({ page, browser, permissionData, onCleanup }, info) => {
  test.setTimeout(300_000);
  if (!permissionData) throw new Error('Не создан временный пользователь');
  const own: { id: string; name: string; textId?: string }[] = [];
  let viewer: BrowserContext | undefined;
  let editor: Page | undefined;
  const row = (id: string) => page.locator(`#table_option tr[rec_id="${id}"]`);
  const openList = async () => {
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/edit_mnemonics/' && r.ok());
    await page.locator('#panel_right [title="Мнемосхемы"]').click();
    await (await loaded).finished();
    await waitForIdle(page);
  };
  onCleanup(async () => {
    if (info.status !== info.expectedStatus) {
      const path = info.outputPath('Список схем перед очисткой.png');
      await page.screenshot({ path, timeout: 3000 }).then(() => info.attach('Список схем перед очисткой', { path, contentType: 'image/png' })).catch(() => {});
    }
    await editor?.close();
    await viewer?.close();
    await recoverResources(browser, newRecoveryJournal());
  });
  await signInAsAdmin(page);
  await openProject(page, projectName);
  await openList();
  for (const prefix of ['Схема', 'Копия', 'Без доступа']) for (const number of [1, 2, 3]) {
    await expect(page.locator('#table_option tr[rec_id]').filter({ has: page.getByRole('cell', { name: `${prefix} ${number}`, exact: true }) }), 'Имя свободно').toHaveCount(0);
  }
  await test.step('Создать две схемы и контрольную схему', async () => {
    for (const name of ['Схема 1', 'Схема 2', 'Схема 3']) {
      await ensureMnemonic(page, name, id => own.push({ id, name }));
      editor = await openMnemonicEditor(page, name);
      const textId = await addMnemonicElement(editor, 'text');
      const input = editor.locator('#table_option input[num_elem="14"]');
      await input.fill(name); await input.press('Tab');
      await saveMnemonicEditor(editor); await editor.close(); editor = undefined;
      own.at(-1)!.textId = textId;
    }
    await setPermissionRights(page, permissionData, 'user', ['enable_edit_config']);
    await setPermissionRights(page, permissionData, 'group', []);
    viewer = await browser.newContext({ baseURL: bootstrapData.baseURL, ignoreHTTPSErrors: true });
    const subject = await viewer.newPage();
    await signIn(subject, { login: permissionData.login, password: permissionData.password });
    await openProject(subject, projectName);
    await openList();
  });
  const sources = own.slice();
  const selected = sources.slice(0, 2).map(item => item.id);
  await test.step('Выбрать все доступные строки и снять выделение', async () => {
    const selectable = await page.locator('#table_option tr[rec_id]').evaluateAll(rows => rows.filter(row => !row.children[0].hasAttribute('not_select')).map(row => row.getAttribute('rec_id')!).sort());
    expect(selectable.length).toBeGreaterThanOrEqual(3);
    const toggle = page.locator('#table_option tr[header]').first().locator('th').first();
    await toggle.click();
    try {
      expect(await page.locator('#table_option td.check_row').evaluateAll(cells => cells.map(cell => cell.parentElement!.getAttribute('rec_id')).sort())).toEqual(selectable);
    } finally { await toggle.click(); }
    await expect(page.locator('#table_option td.check_row')).toHaveCount(0);
  });
  const select = async (ids: string[]) => {
    await openList();
    for (const id of ids) { await requireOwned(page, row(id)); await row(id).locator('td').first().click(); }
    expect(await page.locator('#table_option td.check_row').evaluateAll(cells => cells.map(cell => cell.parentElement!.getAttribute('rec_id')).sort())).toEqual([...ids].sort());
  };
  const acl = async (id: string, kind: 'user' | 'group', allowed: boolean) => {
    await row(id).locator(`td.${kind}`).click();
    const form = page.locator(`#form_edit_accept_on_${kind}s`);
    await expect(form).toBeVisible();
    await expect(form.locator(`tr[id="${permissionData.ids[kind]}"] td`).first()).toHaveClass(allowed ? /\bcheck\b/ : /\buncheck\b/);
    await form.locator('#form_cancel').click();
  };
  const bulkAccess = async (kind: 'user' | 'group', allowed: boolean) => {
    await select(selected);
    await page.locator(`#main_panel_bottom [title="Доступ ${kind === 'user' ? 'пользователей' : 'групп'}"]`).click();
    const form = page.locator(`#form_edit_accept_on_${kind}s`);
    await expect(form).toBeVisible();
    const cell = form.locator(`tr[id="${permissionData.ids[kind]}"] td`).first();
    if (await cell.evaluate(node => node.classList.contains('check')) !== allowed) await cell.click();
    const saved = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === `/save_mnemonic_on_${kind}s/`);
    await form.locator('#form_ok').click();
    const response = await saved;
    expect(response.ok()).toBe(true); expect((await response.json()).error).toBeFalsy();
    expect(JSON.parse(response.request().postData()!).ids.sort()).toEqual([...selected].sort());
    await expect(form).toBeHidden(); await openList();
    for (const item of sources) await acl(item.id, kind, selected.includes(item.id) && allowed);
  };
  const view = async (item: typeof own[number], allowed: boolean) => {
    const response = await viewer!.request.get(`/open_mnemonic/${item.id}/?project_id=${permissionData.ids.project}`, {
      headers: { 'X-Requested-With': 'XMLHttpRequest' }, maxRedirects: 0,
    });
    expect(allowed ? [200] : [403, 404], item.name).toContain(response.status());
    const body = await response.text();
    if (allowed) expect(body).toContain(item.textId!);
    else expect(body).not.toContain(item.textId!);
  };
  await test.step('Выдать личный и групповой доступ выбранным схемам', async () => {
    await bulkAccess('user', true); await bulkAccess('group', true);
    for (const item of sources) await view(item, selected.includes(item.id));
  });
  let captureFailure: unknown;
  await page.context().route('**/data_paste/**', async route => {
    const request = route.request();
    if (new URL(request.url()).origin !== new URL(bootstrapData.baseURL).origin) return route.fallback();
    const body = JSON.parse(request.postData()!);
    expect(body.type).toBe(4); expect([...body.ids].sort()).toEqual([...selected].sort());
    const journal = newRecoveryJournal();
    const before = await page.locator('#table_option tr[rec_id]').evaluateAll(rows => rows.map(node => node.getAttribute('rec_id')!));
    const tokens = sources.slice(0, 2).map(item => ({ source: item, token: journal.begin('mnemonic', before, { projectId: permissionData.ids.project, name: item.name.replace(body.find_name, body.replace_name) }) }));
    try {
      const response = await route.fetch(); const result = await response.json();
      if (result.error) for (const item of tokens) journal.cancel(item.token);
      expect(response.ok()).toBe(true); expect(result.error).toBeFalsy();
      expect(result.data).toHaveLength(2);
      for (const { source, token } of tokens) {
        const copies = result.data.filter((item: { copy_mnemonic_id: string }) => item.copy_mnemonic_id === source.id);
        expect(copies).toHaveLength(1);
        const copy = copies[0]; journal.confirm(token, copy.new_mnemonic_id);
        rememberCreated(page, copy.new_mnemonic_id);
        own.push({ id: copy.new_mnemonic_id, name: copy.name, textId: source.textId });
      }
      await route.fulfill({ response });
    } catch (error) { captureFailure = error; await route.abort(); }
  });
  const duplicate = async (name: string, rights: boolean) => {
    await select(selected);
    await page.locator('#main_panel_bottom [title="Дублировать"]').click();
    const form = page.locator('#form_replace_tags'); await expect(form).toBeVisible();
    await form.locator('#find_name').fill('Схема'); await form.locator('#replace_name').fill(name);
    const checkbox = form.locator('#copy_rights');
    if (await checkbox.isChecked() !== rights) await checkbox.locator('..').locator('span').click();
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === '/data_paste/' && r.request().method() === 'POST');
    await form.locator('#form_ok').click(); await (await saved).finished();
    if (captureFailure) throw captureFailure;
    await expect(form).toBeHidden(); await openList();
    const copies = own.filter(item => item.name.startsWith(`${name} `));
    expect(copies.map(item => item.name).sort()).toEqual([`${name} 1`, `${name} 2`]);
    for (const item of copies) {
      await expect(row(item.id)).toHaveAttribute('fn', item.name.toLowerCase());
      for (const kind of ['user', 'group'] as const) await acl(item.id, kind, rights);
      await view(item, rights);
      editor = await openMnemonicEditor(page, item.name);
      await expect(editor.locator(`#my_svg [id="${item.textId}"]`)).toHaveText(item.name.replace(name, 'Схема'));
      await editor.close(); editor = undefined;
    }
  };
  await test.step('Дублировать выбранные схемы с правами и без прав', async () => {
    await duplicate('Копия', true); await duplicate('Без доступа', false);
  });
  await test.step('Отозвать права у исходных схем, сохранив права копий', async () => {
    await bulkAccess('user', false);
    for (const item of sources.slice(0, 2)) await view(item, true);
    await bulkAccess('group', false);
    for (const item of sources) await view(item, false);
    for (const item of own.filter(item => item.name.startsWith('Копия '))) await view(item, true);
  });
  await test.step('Удалить выбранные схемы и сохранить остальные', async () => {
    const removed = own.filter(item => item.name.startsWith('Копия ')).map(item => item.id);
    await select(removed);
    await page.locator('#main_panel_bottom [title="Удалить"]').click();
    const confirm = page.locator('#my_confirm'); await expect(confirm).toContainText('Удалить мнемосхему(ы)?');
    const deleted = page.waitForResponse(r => new URL(r.url()).pathname === '/delete_mnemonic/' && r.request().method() === 'POST');
    await confirm.locator('#btn_ok_confirm').click(); const response = await deleted;
    expect(JSON.parse(response.request().postData()!).ids.sort()).toEqual([...removed].sort());
    expect((await response.json()).error).toBeFalsy(); await openList();
    for (const item of own) await expect(row(item.id)).toHaveCount(removed.includes(item.id) ? 0 : 1);
    for (const item of sources) {
      editor = await openMnemonicEditor(page, item.name);
      await expect(editor.locator(`#my_svg [id="${item.textId}"]`)).toHaveText(item.name);
      await editor.close(); editor = undefined;
    }
  });
  await info.attach('Схемы и копии', { body: JSON.stringify(own), contentType: 'application/json' });
});
