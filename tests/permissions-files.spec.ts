import { readFile } from 'node:fs/promises';
import { expect, test } from './helpers/test';
import { createFileItem, fileMenu, fileNode, openFileEditor, openFileManager, saveFileText, selectFile } from './helpers/files';
import { openProject, projectName, signIn, signInAsAdmin, signOut } from './helpers/scada';
import { replayUiPost } from './helpers/security';

test.use({ actionTimeout: 10_000, recoveryKinds: ['file_item'] });

test('Доступ к файлу через пользователя и группу', {
  tag: ['@access', '@files', '@rights', '@mixed', '@permissions', '@case-0126'],
}, async ({ page, permissionData, onCleanup }) => {
  test.setTimeout(180_000);
  if (!permissionData) throw new Error('Не создан временный пользователь');
  const filename = 'Проверка доступа.txt';
  let file = '';
  onCleanup(async () => {
    if (!file) return;
    await page.goto('/');
    if (await page.locator('#logout').isVisible()) await signOut(page);
    await signInAsAdmin(page);
    await openProject(page, projectName);
    await openFileManager(page);
    const node = fileNode(page, file);
    if (await node.count()) {
      await expect(node).toHaveText(filename);
      const menu = await fileMenu(page, node);
      await menu.locator('#item_file_delete > button').click();
      const confirm = page.locator('#my_confirm');
      await expect(confirm).toContainText('Удалить выделенные файлы/папки?');
      await confirm.locator('#btn_ok_confirm').click();
      await expect(node).toHaveCount(0);
    }
    await openFileManager(page);
    await expect(node).toHaveCount(0);
  });
  await signInAsAdmin(page);
  await openProject(page, projectName);
  await createFileItem(page, filename, 'file', '', id => { file = id; });
  await openFileManager(page);
  await openFileEditor(page, file);
  let content = 'Начальная запись смены';
  const initial = page.waitForResponse(r => new URL(r.url()).pathname === `/save_editor_file/${file}/` && r.request().method() === 'POST');
  await saveFileText(page, file, content);
  const source = (await initial).request();
  const setAccess = async (kind: 'user' | 'group', read: boolean, write: boolean) => {
    for (const verify of [false, true]) {
      await selectFile(page, file);
      await page.locator(`#param_device td.${kind}`).click();
      const form = page.locator('#form_edit_file_mode');
      await expect(form).toBeVisible();
      const row = form.locator(`#table_data_on_users tr[id="${permissionData.ids[kind]}"]`);
      await expect(row).toHaveCount(1);
      let changed = false;
      for (const [column, allowed] of [read, write].entries()) {
        const cell = row.locator('td').nth(column);
        if (!verify && await cell.evaluate(node => node.classList.contains('check_sms')) !== allowed) {
          const savedCheck = !allowed && await cell.getAttribute('class') === 'check_sms';
          await cell.click();
          // Обработчик сравнивает с "check_sms tbl", а сервер возвращает "check_sms".
          if (savedCheck) {
            await expect(cell).toHaveClass('check_sms tbl');
            await cell.click();
          }
          changed = true;
        }
        await expect(cell).toHaveClass(allowed ? /\bcheck_sms\b/ : /\buncheck_sms\b/);
      }
      if (verify || !changed) {
        await form.locator('#form_cancel').click();
        return;
      }
      const saved = page.waitForResponse(r => new URL(r.url()).pathname === '/save_file_mode/' && r.request().method() === 'POST');
      await form.locator('#form_ok').click();
      const response = await saved;
      expect(response.ok()).toBe(true);
      expect((await response.json()).error).toBeFalsy();
      await expect(form).toBeHidden();
    }
  };
  for (const [index, mode] of [
    { kind: 'user', read: true, write: false },
    { kind: 'user', read: true, write: true },
    { kind: 'group', read: true, write: false },
    { kind: 'group', read: true, write: true },
    { kind: 'none', read: false, write: false },
  ].entries()) {
    await test.step(mode.kind === 'none' ? 'Отозвать чтение и запись'
      : `${mode.kind === 'user' ? 'Пользователь' : 'Группа'}: ${mode.write ? 'чтение и запись' : 'только чтение'}`, async () => {
      for (const kind of ['user', 'group'] as const) await setAccess(kind, mode.kind === kind && mode.read, mode.kind === kind && mode.write);
      await signOut(page);
      await signIn(page);
      await openProject(page, projectName);
      const response = await page.request.get(`/upload_file_manager/${file}/`, { headers: { 'X-Requested-With': 'XMLHttpRequest' }, maxRedirects: 0 });
      const body = await response.text();
      if (mode.read) {
        expect(response.ok()).toBe(true);
        expect(body).toBe(content);
        await openFileManager(page);
        if (mode.write) {
          expect(await openFileEditor(page, file)).toBe(content);
          await expect(page.locator('#form_editor_file .ace_text-layer')).toContainText(content);
        } else {
          await selectFile(page, file);
          const downloading = page.waitForEvent('download', { timeout: 10_000 });
          await page.locator('#param_device td.upload').click();
          const download = await downloading;
          expect(await download.failure()).toBeNull();
          const path = await download.path();
          expect(path).toBeTruthy();
          expect(await readFile(path!, 'utf8')).toBe(content);
        }
      } else expect(body).not.toContain(content);
      const attempted = `Запись смены ${index + 1}`;
      if (mode.write) {
        await saveFileText(page, file, attempted);
        content = attempted;
      } else {
        const rejected = await replayUiPost(page, source, source.url(), Buffer.from(attempted));
        expect([200, 403]).toContain(rejected.status());
        if (await page.locator('#form_editor_file').isVisible()) await page.locator('#form_editor_file .header > .close_form').click();
      }
      await signOut(page);
      await signInAsAdmin(page);
      await openProject(page, projectName);
      await openFileManager(page);
      expect(await openFileEditor(page, file)).toBe(content);
      await page.locator('#form_editor_file .header > .close_form').click();
    });
  }
});
