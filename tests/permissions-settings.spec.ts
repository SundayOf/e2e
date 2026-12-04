import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import { expect, test } from './helpers/test';
import { saveOwned } from './helpers/owned';
import { newRecoveryJournal } from './helpers/recovery';
import { closeMessage, openProject, projectName, signIn, signInAsAdmin, signOut } from './helpers/scada';

test.use({ recoveryKinds: ['options_font'] });

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const headers = { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' };
const fontFile = () => readFile(join(process.env.WINDIR || 'C:/Windows', 'Fonts', 'arialbi.ttf'));

async function enterAdmin(page: Page) {
  await page.goto('/');
  if (await page.locator('#logout').isVisible()) await signOut(page);
  await signInAsAdmin(page);
  await openProject(page, projectName);
}

async function openSettings(page: Page) {
  const options = page.locator('#form_options');
  if (await options.isVisible()) await options.locator('.header > .close_form').click();
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/form_options/' && r.request().method() === 'GET');
  await page.locator('#panel_right [title="Настройки"]').click();
  expect((await loaded).ok()).toBe(true);
  await expect(options).toBeVisible();
  await closeMessage(page);
  return options;
}

async function createFont(page: Page, name: string, onCleanup: (action: () => Promise<void>) => void, info: TestInfo) {
  await enterAdmin(page);
  const options = await openSettings(page);
  const rows = options.locator('#table_options_fonts tr[rec_id]');
  const baseline = await rows.evaluateAll(nodes => nodes.map(node => node.getAttribute('rec_id')!));
  await expect(rows.filter({ has: page.getByRole('cell', { name, exact: true }) }), 'Чужой одноимённый шрифт не изменяем').toHaveCount(0);
  const ids: string[] = [];
  onCleanup(async () => {
    if (info.status !== info.expectedStatus) await page.screenshot({ path: info.outputPath('Настройки перед очисткой.png'), timeout: 3000 }).catch(() => {});
    await enterAdmin(page);
    await openSettings(page);
    for (const id of [...ids].reverse()) {
      const row = options.locator(`#table_options_fonts tr[rec_id="${id}"]`);
      if (!await row.count()) continue;
      await row.locator('td.delete').click();
      const confirm = page.locator('#my_confirm');
      await expect(confirm).toContainText('Удалить шрифт');
      const removed = page.waitForResponse(r => new URL(r.url()).pathname === '/delete_options_font/' && r.request().method() === 'POST');
      await confirm.locator('#btn_ok_confirm').click();
      const response = await removed;
      expect(response.ok()).toBe(true);
      expect((await response.json()).error).toBeFalsy();
    }
    await openSettings(page);
    for (const id of ids) await expect(options.locator(`tr[rec_id="${id}"]`)).toHaveCount(0);
    expect(await rows.evaluateAll(nodes => nodes.map(node => node.getAttribute('rec_id')))).toEqual(expect.arrayContaining(baseline));
    await options.locator('.header > .close_form').click();
  });
  await options.getByText('+Добавить', { exact: true }).click();
  const editor = page.locator('#form_edit_options_font');
  await expect(editor).toBeVisible();
  await editor.locator('#name').fill(name);
  const id = await saveOwned(page, '/save_options_font/', 'font_id', () => editor.locator('#form_ok').click());
  ids.push(id);
  await expect(editor).toBeHidden();
  await openSettings(page);
  const row = options.locator(`#table_options_fonts tr[rec_id="${id}"]`);
  await expect(row).toContainText(name);
  return { id, ids, baseline, options, row };
}

async function upload(page: Page, id: string, file: { name: string; mimeType: string; buffer: Buffer }) {
  const chooser = page.waitForEvent('filechooser');
  await page.locator(`#table_options_fonts tr[rec_id="${id}"] td.download`).click();
  const uploaded = page.waitForResponse(r => new URL(r.url()).pathname === `/download_options_font/${id}/` && r.request().method() === 'POST');
  await (await chooser).setFiles(file);
  const response = await uploaded;
  let error = false;
  try { error = !!(await response.json()).error; } catch { error = !response.ok(); }
  return { status: response.status(), rejected: !response.ok() || error };
}

async function fontHash(page: Page, id: string) {
  const response = await page.request.get(`/upload_options_font/${id}/`);
  expect(response.ok()).toBe(true);
  return hash(await response.body());
}

test('Повторная и неподходящая загрузка шрифта', {
  tag: ['@settings', '@base', '@mixed', '@permissions', '@case-0132'],
}, async ({ page, onCleanup }, info) => {
  test.setTimeout(120_000);
  const font = await createFont(page, 'Шрифт проверки формата', onCleanup, info);
  const fixture = await fontFile();
  const valid = { name: 'Шрифт панели.ttf', mimeType: 'font/ttf', buffer: fixture };
  const expectedHash = hash(fixture);
  for (const attempt of ['Первая загрузка', 'Повторная загрузка']) {
    await test.step(attempt, async () => {
      expect((await upload(page, font.id, valid)).rejected).toBe(false);
      await openSettings(page);
      await expect(font.row).toContainText('Шрифт проверки формата');
      expect(await fontHash(page, font.id)).toBe(expectedHash);
      expect(await font.options.locator('tr[rec_id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('rec_id')))).toEqual(expect.arrayContaining([...font.baseline, font.id]));
    });
  }
  for (const sample of [
    { name: 'Пустой шрифт.ttf', mimeType: 'font/ttf', buffer: Buffer.alloc(0) },
    { name: 'Повреждённый шрифт.ttf', mimeType: 'font/ttf', buffer: Buffer.from('This is not a font') },
    { name: 'Текст вместо шрифта.txt', mimeType: 'text/plain', buffer: Buffer.from('This is not a font') },
  ]) {
    await test.step(sample.name, async () => {
      const result = await upload(page, font.id, sample);
      await info.attach(sample.name + '.json', { body: JSON.stringify(result), contentType: 'application/json' });
      if (!result.rejected) await page.screenshot({ path: info.outputPath(sample.name + '.png') });
      expect.soft(result.rejected, 'Неподходящий файл должен быть отклонён').toBe(true);
      await closeMessage(page);
      await openSettings(page);
      const resource = await page.request.get(`/upload_options_font/${font.id}/`);
      const preserved = resource.ok() && hash(await resource.body()) === expectedHash;
      expect.soft(preserved, 'Прежний корректный файл должен сохраниться').toBe(true);
      if (!preserved) {
        expect((await upload(page, font.id, valid)).rejected).toBe(false);
        await openSettings(page);
        expect(await fontHash(page, font.id)).toBe(expectedHash);
      }
    });
  }
});

test('Настройки шрифтов защищены от изменения обычным пользователем', {
  tag: ['@settings', '@access', '@base', '@mixed', '@permissions', '@case-0133'],
}, async ({ page, permissionData, onCleanup }, info) => {
  test.setTimeout(120_000);
  if (!permissionData) throw new Error('Не создан временный пользователь');
  const font = await createFont(page, 'Шрифт проверки доступа', onCleanup, info);
  const fixture = await fontFile();
  expect((await upload(page, font.id, { name: 'Шрифт панели.ttf', mimeType: 'font/ttf', buffer: fixture })).rejected).toBe(false);
  await openSettings(page);
  expect(await fontHash(page, font.id)).toBe(hash(fixture));
  await expect(font.options.getByRole('cell', { name: 'Недоступный шрифт', exact: true }), 'Занятое имя не используем в попытке создания').toHaveCount(0);
  await font.options.locator('.header > .close_form').click();
  await signOut(page);
  await signIn(page);
  await expect(page.locator('#panel_right [title="Настройки"]')).toBeHidden();
  const results: { action: string; status: number }[] = [];
  for (const route of ['/form_options/', `/edit_options_font/${font.id}/`, `/upload_options_font/${font.id}/`]) {
    const response = await page.request.get(route, { headers, maxRedirects: 0 });
    results.push({ action: route, status: response.status() });
  }
  const journal = newRecoveryJournal();
  const token = journal.begin('options_font', [...font.baseline, font.id], { name: 'Недоступный шрифт' });
  const created = await page.request.post('/save_options_font//', { headers, data: JSON.stringify({ name: 'Недоступный шрифт' }), maxRedirects: 0 });
  let body: { error?: unknown; font_id?: string } = {};
  let creationRejected = false;
  try { body = await created.json(); } catch { /* Отказ доступа может быть HTML. */ }
  if (created.ok() && !body.error && body.font_id) {
    journal.confirm(token, body.font_id);
    font.ids.push(body.font_id);
  } else if (created.status() === 403 || body.error) creationRejected = true;
  else throw new Error('Неизвестный результат попытки создания шрифта');
  results.push({ action: '/save_options_font//', status: created.status() });
  const renamed = await page.request.post(`/save_options_font/${font.id}/`, { headers, data: JSON.stringify({ name: 'Изменённый шрифт' }), maxRedirects: 0 });
  results.push({ action: 'Переименование', status: renamed.status() });
  const replacement = await readFile(join(process.env.WINDIR || 'C:/Windows', 'Fonts', 'arial.ttf'));
  const uploaded = await page.request.post(`/download_options_font/${font.id}/`, { headers: { 'X-Requested-With': 'XMLHttpRequest' }, multipart: {
    input_font_download: { name: 'Другой шрифт.ttf', mimeType: 'font/ttf', buffer: replacement },
  }, maxRedirects: 0 });
  results.push({ action: 'Загрузка', status: uploaded.status() });
  const removed = await page.request.post('/delete_options_font/', { headers, data: JSON.stringify({ ids: [font.id] }), maxRedirects: 0 });
  results.push({ action: 'Удаление', status: removed.status() });
  await info.attach('Доступ к настройкам', { body: JSON.stringify(results), contentType: 'application/json' });
  for (const result of results) expect.soft(result.status, result.action).toBe(403);
  await enterAdmin(page);
  await openSettings(page);
  const actualIds = await font.options.locator('tr[rec_id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('rec_id')!));
  if (creationRejected) {
    expect(actualIds.filter(id => !font.baseline.includes(id) && !font.ids.includes(id)), 'Отказ создания не должен оставлять новую запись').toEqual([]);
    journal.cancel(token);
  }
  await expect(font.row).toContainText('Шрифт проверки доступа');
  expect(await fontHash(page, font.id)).toBe(hash(fixture));
  expect(await font.options.locator('tr[rec_id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('rec_id')))).toEqual(expect.arrayContaining([...font.baseline, font.id]));
});
