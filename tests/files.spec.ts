import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { errors, type Download } from '@playwright/test';
import { expect, test } from './helpers/test';
import { testIdentity } from './helpers/bootstrap-data';
import { ensureProject, openProject, projectName, signInAsAdmin, signIn, signOut } from './helpers/scada';
import { newRecoveryJournal, recoverResources } from './helpers/recovery';
import { cleanupFileFolder, createFileItem, expandFileFolder, fileMenu, fileNode, openFileEditor, openFileManager, renameFileItem, saveFileText, selectFile } from './helpers/files';

test.use({ recoveryKinds: ['file_item'] });

test.beforeEach(async ({ page, onCleanup }, info) => {
  await (info.tags.includes('@mixed') ? signInAsAdmin : signIn)(page);
  await ensureProject(page, projectName);
  await openProject(page, projectName);
  await openFileManager(page);
  const snapshot = () => page.locator('#main .devices_tree_title[item_id]').evaluateAll(nodes =>
    nodes.map(node => ({ id: node.getAttribute('item_id'), name: node.textContent?.trim() })));
  const initial = await snapshot();
  onCleanup(async () => {
    await openFileManager(page);
    expect(await snapshot(), 'Существующие файлы и папки сохранены').toEqual(expect.arrayContaining(initial));
  });
});

test('Создание и переименование папки и текстового файла', { tag: ['@files', '@fil02', '@fil03', '@base', '@case-0020'] }, async ({ page, onCleanup }) => {
  test.setTimeout(60_000);
  const original = 'Папка 1', renamed = 'Изменённая папка 1';
  onCleanup(async () => {
    await cleanupFileFolder(page, original);
    await cleanupFileFolder(page, renamed);
  });
  const folder = await createFileItem(page, original, 'folder');
  const nested = await createFileItem(page, 'Папка 2', 'folder', folder);
  await openFileManager(page);
  await expandFileFolder(page, folder);
  await renameFileItem(page, nested, 'Изменённая папка 2');
  const file = await createFileItem(page, 'Файл.txt', 'file', folder);
  await openFileManager(page);
  await expandFileFolder(page, folder);
  await openFileEditor(page, file);
  await saveFileText(page, file, 'Значение: 12.5\nТекст 1');
  expect(await openFileEditor(page, file)).toBe('Значение: 12.5\nТекст 1');
  await expect(page.locator('#form_editor_file .ace_text-layer')).toContainText('Текст 1');
  await saveFileText(page, file, 'Значение: 25\nТекст 2');
  await renameFileItem(page, file, 'Изменённый файл.txt');
  await renameFileItem(page, folder, renamed);
  await openFileManager(page);
  await expect(fileNode(page, folder)).toHaveText(renamed);
  await expandFileFolder(page, folder);
  await expect(fileNode(page, nested)).toHaveText('Изменённая папка 2');
  await expect(fileNode(page, file)).toHaveText('Изменённый файл.txt');
  expect(await openFileEditor(page, file)).toBe('Значение: 25\nТекст 2');
  await expect(page.locator('#form_editor_file .ace_text-layer')).toContainText('Текст 2');
  await page.locator('#form_editor_file .header > .close_form').click();
  await cleanupFileFolder(page, renamed);
  await expect(fileNode(page, file)).toHaveCount(0);
  await expect(fileNode(page, nested)).toHaveCount(0);
});

test('Загрузка и скачивание файла без повреждений', { tag: ['@files', '@fil04', '@base', '@case-0021'] }, async ({ page, onCleanup }, info) => {
  test.setTimeout(300_000);
  page.setDefaultTimeout(15_000);
  const name = 'Папка';
  const sample = Buffer.from(Array.from({ length: 1024 }, (_, i) => i % 256));
  const popups: typeof page[] = [];
  page.on('popup', popup => { popups.push(popup); });
  onCleanup(async () => {
    for (const popup of popups) if (!popup.isClosed()) await popup.close();
    await cleanupFileFolder(page, name);
  });
  const folder = await createFileItem(page, name, 'folder');
  const check = async (download: Download, filename: string, method: string) => {
    expect(await download.failure()).toBeNull();
    await info.attach(`${method}: имя файла`, { body: download.suggestedFilename(), contentType: 'text/plain' });
    expect.soft(download.suggestedFilename(), `${method}: сохранено точное имя`).toBe(filename);
    const path = await download.path(); expect(path).toBeTruthy(); const result = await readFile(path!);
    expect(result.length).toBe(sample.length);
    expect(createHash('sha256').update(result).digest('hex')).toBe(createHash('sha256').update(sample).digest('hex'));
  };
  for (const filename of ['Data.bin', 'Файл.bin']) await test.step(`Загрузить и скачать «${filename}» двумя способами`, async () => {
    const file = await createFileItem(page, filename, 'file', folder);
    await openFileManager(page); await expandFileFolder(page, folder); await selectFile(page, file);
    const uploaded = page.waitForResponse(r => new URL(r.url()).pathname === `/download_file_manager/${file}/`, { timeout: 10_000 });
    await page.locator('#input_file_download').setInputFiles({ name: filename, mimeType: 'application/octet-stream', buffer: sample });
    const upload = await uploaded; expect(upload.ok()).toBe(true); expect((await upload.json()).error).toBeFalsy();
    await openFileManager(page); await expandFileFolder(page, folder); await selectFile(page, file);
    const downloading = page.waitForEvent('download', { timeout: 10_000 }); await page.locator('#param_device td.upload').click(); await check(await downloading, filename, 'Параметры');
    const menu = await fileMenu(page, fileNode(page, file));
    const contextDownload = page.waitForEvent('download', { timeout: 5000 }).catch(error => { if (!(error instanceof errors.TimeoutError)) throw error; return null; });
    await menu.locator('#item_file_upload > button').click(); const download = await contextDownload;
    await info.attach('Контекстное скачивание', { body: JSON.stringify({ filename, downloadStarted: !!download, popups: popups.filter(p => !p.isClosed()).map(p => p.url()) }), contentType: 'application/json' });
    expect.soft(download, 'Контекстная команда скачивает выбранный файл').not.toBeNull();
    if (download) await check(download, filename, 'Контекстное меню');
    for (const popup of popups) if (!popup.isClosed()) {
      const path = info.outputPath(`${filename}-контекст.png`); await popup.screenshot({ path, timeout: 3000 }).then(() => info.attach('Контекстная команда', { path, contentType: 'image/png' })).catch(() => {}); await popup.close();
    }
  });
});

test('Проверка имени файла сохраняет исходные данные', { tag: ['@files', '@base', '@case-0203'] }, async ({ page, browser, onCleanup }, info) => {
  test.setTimeout(300_000); page.setDefaultTimeout(15_000); onCleanup(async () => { await recoverResources(browser, newRecoveryJournal()); });
  const folder = await createFileItem(page, 'Папка', 'folder');
  const file = await createFileItem(page, 'Файл.txt', 'file', folder); await openFileManager(page); await expandFileFolder(page, folder); await openFileEditor(page, file); await saveFileText(page, file, 'Исходный текст');
  const control = await createFileItem(page, 'Другой файл.txt', 'file', folder); await openFileManager(page); await expandFileFolder(page, folder); await openFileEditor(page, control); await saveFileText(page, control, 'Контрольный текст');
  const form = page.locator('#form_edit_file_item');
  const validation = page.locator('#div_msg.msg_alert, #div_msg.msg_error');
  const dismiss = async () => { await expect(validation).toBeVisible(); await validation.locator('.msg_close').click(); await expect(validation).toBeHidden(); };
  const ids = async () => page.locator(`#panel_main2 #main #children_${folder} .devices_tree_title[item_id]`).evaluateAll(nodes => nodes.map(node => node.getAttribute('item_id')).sort());
  for (const name of ['Файл.txt', '']) await test.step(name ? 'Отклонить одинаковое имя файла' : 'Отклонить пустое имя файла', async () => {
    await openFileManager(page); await expandFileFolder(page, folder); const before = await ids(); const menu = await fileMenu(page, fileNode(page, folder));
    await menu.locator('#add_file > button').hover(); await menu.locator('#item_file_add > button').click(); await expect(form).toBeVisible();
    await form.locator('#parent_id').selectOption(folder); await form.locator('#name').fill(name);
    const saved = name ? page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/save_file_item//') : undefined;
    await form.locator('#form_ok').click();
    if (saved) { const response = await saved; expect(response.ok()).toBe(true); expect((await response.json()).error).toBeTruthy(); }
    await expect(validation).toContainText(name ? 'Такое название уже есть на этом уровне' : 'Не введено название');
    await expect(form).toBeVisible(); await dismiss(); await form.locator('#form_cancel').click();
    await openFileManager(page); await expandFileFolder(page, folder); expect(await ids()).toEqual(before);
  });
  await test.step('Обработать длинное имя без потери файла', async () => {
    const menu = await fileMenu(page, fileNode(page, control)); await menu.locator('#item_file_edit > button').click(); await expect(form).toBeVisible();
    const input = form.locator('#name'); const limit = await input.evaluate(node => (node as HTMLInputElement).maxLength);
    const length = limit > 0 ? Math.min(limit, 256) : 256;
    const name = 'а'.repeat(length - 4) + '.txt'; await input.fill(name); await expect(input).toHaveValue(name);
    const saved = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === `/save_file_item/${control}/`);
    await form.locator('#form_ok').click(); const response = await saved; expect(response.ok()).toBe(true); const rejected = !!(await response.json()).error;
    if (rejected) { await expect(form).toBeVisible(); await dismiss(); await form.locator('#form_cancel').click(); }
    else await expect(form).toBeHidden();
    await openFileManager(page); await expandFileFolder(page, folder); await expect(fileNode(page, control)).toHaveText(rejected ? 'Другой файл.txt' : name);
    await info.attach('Длинное имя', { body: JSON.stringify({ length: name.length, maxLength: limit, result: rejected ? 'rejected' : 'saved' }), contentType: 'application/json' });
  });
  for (const [id, text] of [[file, 'Исходный текст'], [control, 'Контрольный текст']]) {
    expect(await openFileEditor(page, id)).toBe(text); await page.locator('#form_editor_file #form_cancel').click();
  }
});

test('Отмена редактирования файла сохраняет записанный текст', { tag: ['@files', '@base', '@case-0204'] }, async ({ page, onCleanup }) => {
  test.setTimeout(300_000); page.setDefaultTimeout(15_000); onCleanup(async () => { await cleanupFileFolder(page, 'Папка'); });
  const folder = await createFileItem(page, 'Папка', 'folder'); const file = await createFileItem(page, 'Файл.txt', 'file', folder);
  const original = 'Сохранённый текст\nСтрока 2'; await openFileManager(page); await expandFileFolder(page, folder); await openFileEditor(page, file); await saveFileText(page, file, original);
  for (const selector of ['#form_cancel', '.header > .close_form']) await test.step(selector === '#form_cancel' ? 'Отменить правку кнопкой' : 'Закрыть несохранённую правку крестиком', async () => {
    expect(await openFileEditor(page, file)).toBe(original); const form = page.locator('#form_editor_file');
    await form.locator('#editor_file .ace_text-input').focus(); await page.keyboard.press('Control+A'); await page.keyboard.insertText('Несохранённый текст');
    await expect(form.locator('.ace_text-layer')).toContainText('Несохранённый текст'); await form.locator(selector).click(); await expect(form).toBeHidden();
    await openFileManager(page); await expandFileFolder(page, folder); expect(await openFileEditor(page, file)).toBe(original); await form.locator('#form_cancel').click();
  });
});

test('Запрет чтения, изменения и удаления файла без прав', { tag: ['@files', '@fil09', '@access', '@mixed', '@permissions', '@case-0057'] }, async ({ page, onCleanup }) => {
  test.setTimeout(300_000);
  const name = 'Папка', filename = 'Файл.txt';
  const original = 'Контрольная запись: доступ ограничен';
  let role: 'admin' | 'operator' | 'none' = 'admin';
  onCleanup(async () => {
    if (role === 'operator') {
      await signOut(page);
      role = 'none';
    }
    if (role === 'none') await signInAsAdmin(page);
    await openProject(page, projectName);
    await cleanupFileFolder(page, name);
  });
  const folder = await createFileItem(page, name, 'folder');
  const file = await createFileItem(page, filename, 'file', folder);
  await openFileManager(page);
  await expandFileFolder(page, folder);
  await openFileEditor(page, file);
  await saveFileText(page, file, original);
  expect(await openFileEditor(page, file)).toBe(original);
  await page.locator('#form_editor_file .header > .close_form').click();
  await selectFile(page, file);
  for (const kind of ['user', 'group'] as const) {
    await page.locator(`#param_device td.${kind}`).click();
    const form = page.locator('#form_edit_file_mode');
    await expect(form).toBeVisible();
    const row = form.locator(`#table_data_on_users tr[id="${await testIdentity(page, kind)}"]`);
    await expect(row).toHaveCount(1);
    await expect(row.locator('td').nth(0)).not.toHaveClass(/\bcheck_sms\b/);
    await expect(row.locator('td').nth(1)).not.toHaveClass(/\bcheck_sms\b/);
    await form.locator('#form_cancel').click();
  }
  const projectId = new URL(page.url()).searchParams.get('project_id');
  expect(projectId).toBeTruthy();
  const ajax = { 'X-Requested-With': 'XMLHttpRequest' };
  const jsonForm = { ...ajax, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' };
  const editedContent = 'Изменённая запись';
  const write = () => page.request.post(`/save_editor_file/${file}/`, { data: editedContent, headers: ajax });
  const rename = () => page.request.post(`/save_file_item/${file}/?project_id=${projectId}`, {
    data: JSON.stringify({ name: 'Изменённый файл.txt', parent_id: folder, type_id: 1 }), headers: jsonForm,
  });
  const remove = () => page.request.post(`/delete_file_item/?project_id=${projectId}`, {
    data: JSON.stringify({ ids: [file] }), headers: jsonForm,
  });
  await signOut(page);
  role = 'none';
  await signIn(page);
  role = 'operator';
  await openProject(page, projectName);
  const read = await page.request.get(`/load_file/${file}/`, { headers: ajax, maxRedirects: 0 });
  expect(await read.text()).not.toContain(original);
  const deniedDownload = await page.request.get(`/upload_file_manager/${file}/`, { headers: ajax, maxRedirects: 0 });
  expect(await deniedDownload.text()).not.toContain(original);
  const saved = await write();
  const renamed = await rename();
  const removed = await remove();
  await test.info().attach('Статусы запросов без ACL', {
    body: JSON.stringify({ read: read.status(), download: deniedDownload.status(), write: saved.status(), rename: renamed.status(), delete: removed.status() }), contentType: 'application/json',
  });
  await signOut(page);
  role = 'none';
  await signInAsAdmin(page);
  role = 'admin';
  await openProject(page, projectName);
  await openFileManager(page);
  await expandFileFolder(page, folder);
  await expect(fileNode(page, file)).toHaveText(filename);
  expect(await openFileEditor(page, file)).toBe(original);
  await page.locator('#form_editor_file .header > .close_form').click();
  const allowedDownload = await page.request.get(`/upload_file_manager/${file}/`, { headers: ajax, maxRedirects: 0 });
  expect(allowedDownload.ok()).toBe(true);
  expect(await allowedDownload.text()).toBe(original);
  expect((await write()).ok()).toBe(true);
  expect(await openFileEditor(page, file)).toBe(editedContent);
  await page.locator('#form_editor_file .header > .close_form').click();
  expect((await rename()).ok()).toBe(true);
  await openFileManager(page);
  await expandFileFolder(page, folder);
  await expect(fileNode(page, file)).toHaveText('Изменённый файл.txt');
  expect((await remove()).ok()).toBe(true);
  await openFileManager(page);
  await expect(fileNode(page, file)).toHaveCount(0);
});
