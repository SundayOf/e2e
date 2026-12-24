import type { BrowserContext, Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { setObjectAccess } from './helpers/access';
import { bootstrapData } from './helpers/bootstrap-data';
import { addMnemonicElement } from './helpers/mnemonic-scene';
import { deleteMnemonic, ensureMnemonic, openMnemonicEditor, saveMnemonicEditor } from './helpers/mnemonic';
import { setPermissionRights } from './helpers/permissions';
import { openProject, projectName, signIn, signInAsAdmin, signOut } from './helpers/scada';

test.use({ actionTimeout: 10_000, isolatedUser: true, recoveryKinds: ['mnemonic'] });

test('Сохранение схемы требует права редактирования', { tag: ['@mnemonic', '@base', '@case-0188'] }, async ({ page, browser, permissionData, onCleanup }, info) => {
  test.setTimeout(300_000);
  if (!permissionData) throw new Error('Не создан временный пользователь');
  const name = 'Схема';
  let id = '';
  let textId = '';
  let editor: Page | undefined;
  let operator: BrowserContext | undefined;
  const openList = async () => {
    const loaded = page.waitForResponse(response => new URL(response.url()).pathname === '/edit_mnemonics/' && response.ok());
    await page.locator('#panel_right [title="Мнемосхемы"]').click();
    await (await loaded).finished();
  };
  onCleanup(async () => {
    if (info.status !== info.expectedStatus) for (const [index, tab] of [...page.context().pages(), ...(operator?.pages() || [])].entries()) {
      if (tab.isClosed()) continue;
      const path = info.outputPath(`Схема и права перед очисткой ${index + 1}.png`);
      await tab.screenshot({ path, timeout: 2000 }).then(() => info.attach(`Схема и права ${index + 1}`, { path, contentType: 'image/png' })).catch(() => {});
    }
    await operator?.close();
    if (editor && !editor.isClosed()) await editor.close();
    if (!id) return;
    await page.goto('/');
    await openProject(page, projectName);
    await openList();
    const row = page.locator(`#table_option tr[rec_id="${id}"]`);
    if (await row.count()) {
      await expect(row.getByRole('cell', { name, exact: true })).toBeVisible();
      await deleteMnemonic(page, name);
    }
    await openList();
    await expect(row).toHaveCount(0);
  });
  await signInAsAdmin(page);
  await openProject(page, projectName);
  let url = '';
  let body = '';
  let contentType = '';
  await test.step('Создать и сохранить собственную схему', async () => {
    await ensureMnemonic(page, name, created => { id = created; });
    editor = await openMnemonicEditor(page, name);
    textId = await addMnemonicElement(editor, 'text');
    const text = editor.locator('#table_option input[num_elem="14"]');
    await text.fill('Сохранено');
    await text.press('Tab');
    const sent = editor.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/save_editor_mnemonic/'));
    await saveMnemonicEditor(editor);
    const request = await sent;
    url = request.url();
    const original = request.postData()!;
    body = original.replaceAll('Сохранено', 'Изменено');
    expect(body, 'В запросе изменён только текст собственной схемы').not.toBe(original);
    contentType = request.headers()['content-type'];
    await editor.close();
    await openList();
    await setObjectAccess(page, page.locator(`#table_option tr[rec_id="${id}"]`), 'mnemonic', 'user', true);
  });
  const snapshot = async (label: string) => {
    if (editor && !editor.isClosed()) await editor.close();
    await openList();
    editor = await openMnemonicEditor(page, name);
    await expect(editor.locator(`#my_svg [id="${textId}"]`)).toHaveText(label);
    return editor.locator('#my_svg').evaluate(node => node.innerHTML);
  };
  const baseline = await snapshot('Сохранено');
  await setPermissionRights(page, permissionData, 'group', []);
  await setPermissionRights(page, permissionData, 'user', ['enable_edit_config']);
  operator = await browser.newContext({ baseURL: bootstrapData.baseURL, ignoreHTTPSErrors: true });
  const subject = await operator.newPage();
  const enter = async () => {
    await signIn(subject, { login: permissionData.login, password: permissionData.password });
    await openProject(subject, projectName);
  };
  await enter();
  const headers = { 'Content-Type': contentType, 'X-Requested-With': 'XMLHttpRequest' };
  let rejectedStatus = 0;
  await test.step('Запретить сохранение без права, сохранив просмотр', async () => {
    await expect(subject.locator('#panel_right [title="Мнемосхемы"]')).toBeHidden();
    const viewed = await subject.request.get(`/open_mnemonic/${id}/?project_id=${permissionData.ids.project}`, { headers: { 'X-Requested-With': 'XMLHttpRequest' }, maxRedirects: 0 });
    expect(viewed.ok(), 'Личный ACL просмотра включён').toBe(true);
    const rejected = await subject.request.post(url, { data: body, headers, maxRedirects: 0 });
    rejectedStatus = rejected.status();
    expect([200, 403, 404]).toContain(rejectedStatus);
    if (rejectedStatus === 200) expect((await rejected.json()).error, 'Сервер явно отклоняет сохранение').toBeTruthy();
    expect(await snapshot('Сохранено'), 'Свежее содержимое схемы не изменилось').toBe(baseline);
  });
  await test.step('Выдать право и сохранить тот же запрос', async () => {
    await setPermissionRights(page, permissionData, 'user', ['enable_edit_config', 'enable_edit_mnemonics']);
    await signOut(subject);
    await enter();
    await expect(subject.locator('#panel_right [title="Мнемосхемы"]')).toBeVisible();
    const accepted = await subject.request.post(url, { data: body, headers, maxRedirects: 0 });
    expect(accepted.ok()).toBe(true);
    await snapshot('Изменено');
    await info.attach('Сохранение с правом и без него', { body: JSON.stringify({ mnemonicId: id, textId, rejectedStatus, acceptedStatus: accepted.status(), sameRequest: true }), contentType: 'application/json' });
  });
});
