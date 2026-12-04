import { randomBytes } from 'node:crypto';
import type { Browser, Locator, Page, TestInfo } from '@playwright/test';
import { expect, test } from './helpers/test';
import { readEditRights, setTagWriteAccess } from './helpers/access';
import { rememberCreated, requireOwned } from './helpers/owned';
import { cleanupPermissions, createPermissionUser, newPermissionState, setPermissionProjectAccess, setPermissionRights } from './helpers/permissions';
import { bootstrapData } from './helpers/bootstrap-data';
import { replayUiPost } from './helpers/security';
import { closeMessage, deleteVirtualDeviceIfPresent, ensureVirtualDevice, ensureVirtualTag, expectTagValueUnchanged, openDeviceTags, openDeviceTree, openProject, projectName, setTagValue, signIn, signInAsAdmin, signOut, waitForIdle } from './helpers/scada';

test.use({ recoveryKinds: ['user', 'device', 'tag'] });
const tags = ['@users', '@access', '@base', '@mixed', '@permissions'];
const headers = { 'X-Requested-With': 'XMLHttpRequest' };

async function openUsers(page: Page) {
  await waitForIdle(page);
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/edit_users/' && r.ok());
  await page.locator('#panel_right [title="Пользователи"]').click();
  await (await loaded).finished();
  await expect(page.locator('#table_option')).toBeVisible();
  await closeMessage(page);
}

async function editUser(page: Page, id: string) {
  await openUsers(page);
  const row = page.locator(`#table_option tr[rec_id="${id}"]`);
  await requireOwned(page, row);
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/edit_user/${id}/` && r.ok());
  await row.locator('td.edit').click();
  await (await loaded).finished();
  const form = page.locator('#form_edit_user:visible');
  await expect(form).toBeVisible();
  return form;
}

async function toggle(form: Locator, id: string, value: boolean) {
  const input = form.locator(`#${id}`);
  if (await input.isChecked() !== value) await input.locator('..').locator('span').click();
  await expect(input).toBeChecked({ checked: value });
}

async function saveUser(page: Page, id: string, form: Locator, afterSaved?: () => Promise<void>) {
  const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_user/${id}/` && r.request().method() === 'POST');
  await form.locator('#form_ok').click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  expect((await response.json()).error).toBeFalsy();
  await afterSaved?.();
  await expect(form).toBeHidden();
  await closeMessage(page);
}

async function setEnabled(page: Page, id: string, enabled: boolean, afterSaved?: () => Promise<void>) {
  const form = await editUser(page, id);
  await expect(form.locator('#change_password')).not.toBeChecked();
  await toggle(form, 'enabled', enabled);
  await saveUser(page, id, form, afterSaved);
  const fresh = await editUser(page, id);
  await expect(fresh.locator('#enabled')).toBeChecked({ checked: enabled });
  await fresh.locator('#form_cancel').click();
}

async function deleteUser(page: Page, id: string, afterSaved?: () => Promise<void>) {
  await openUsers(page);
  const row = page.locator(`#table_option tr[rec_id="${id}"]`);
  await requireOwned(page, row);
  await row.locator('td.delete').click();
  const confirm = page.locator('#my_confirm');
  await expect(confirm).toContainText('Удалить');
  const removed = page.waitForResponse(r => new URL(r.url()).pathname === '/delete_user/' && r.request().method() === 'POST');
  await confirm.locator('#btn_ok_confirm').click();
  const response = await removed;
  expect(response.ok()).toBe(true);
  const result = await response.json();
  expect(result.error).toBeFalsy();
  expect(result.ids).toEqual([id]);
  await afterSaved?.();
  await openUsers(page);
  await expect(row).toHaveCount(0);
}

async function submitCreation(page: Page, form: Locator) {
  let submitted = 0;
  const completed: Promise<unknown>[] = [];
  const watch = (request: import('@playwright/test').Request) => {
    if (request.method() !== 'POST' || new URL(request.url()).pathname !== '/save_user//') return;
    submitted++;
    completed.push(request.response().then(response => response?.finished()));
  };
  page.on('request', watch);
  try {
    await form.locator('#form_ok').click();
    // Отрицательное окно для отложенного AJAX, не SLA сервера.
    await page.waitForTimeout(300);
    await Promise.all(completed);
    await expect(page.locator('#div_msg').filter({ hasText: 'Пожалуйста, подождите' })).toBeHidden();
    return submitted;
  } finally { page.off('request', watch); }
}

async function checkLogin(browser: Browser, credentials: { login: string; password: string }, allowed: boolean, info: TestInfo, label: string) {
  const context = await browser.newContext({ baseURL: bootstrapData.baseURL, ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    await page.goto('/');
    await page.getByRole('textbox', { name: 'Логин' }).fill(credentials.login);
    await page.locator('input[type="password"]').fill(credentials.password);
    const submitted = page.waitForResponse(r => new URL(r.url()).pathname === '/set_login/' && r.request().method() === 'POST');
    await page.getByText('Вход', { exact: true }).click();
    const response = await submitted;
    let error = !response.ok();
    try { error ||= !!(await response.json()).error; } catch { /* Успешный переход может уничтожить JSON; вход дополнительно проверяется по UI. */ }
    await info.attach(label, { body: JSON.stringify({ status: response.status(), error }), contentType: 'application/json' });
    if (error === allowed) await page.screenshot({ path: info.outputPath(label + '.png') });
    if (allowed) {
      expect(error, 'Корректные данные активного пользователя разрешают вход').toBe(false);
      await expect(page.locator('#logout')).toBeVisible();
    } else {
      expect.soft(error, 'Вход должен быть отклонён').toBe(true);
      await expect.soft(page.locator('#logout')).toHaveCount(0);
      const protectedRead = await page.request.get('/select_projects/', { headers, maxRedirects: 0 });
      const denied = [401, 403, 404].includes(protectedRead.status()) ||
        protectedRead.status() >= 300 && protectedRead.status() < 400 && /\/login\//.test(protectedRead.headers().location || '');
      expect.soft(denied, 'После отказа нет доступа к проектам').toBe(true);
    }
  } finally { await context.close(); }
}

test.beforeEach(async ({ page }) => { await signInAsAdmin(page); });

test('Переименование пользователя сохраняет его свойства', { tag: [...tags, '@case-0134'] }, async ({ page, permissionData }) => {
  if (!permissionData) throw new Error('Не создан временный пользователь');
  const id = permissionData.ids.user;
  const form = await editUser(page, id);
  await expect(form.locator('#login')).toHaveValue(permissionData.login);
  await expect(form.locator('#enabled')).toBeChecked();
  await expect(form.locator('#change_password')).not.toBeChecked();
  const snapshot = () => form.locator('input:not([type="password"]):not([type="hidden"]), select, textarea').evaluateAll(nodes =>
    Object.fromEntries(nodes.filter(node => node.id && node.id !== 'change_password' && !node.id.startsWith('iti-') &&
      (node instanceof HTMLInputElement && ['checkbox', 'radio'].includes(node.type) || !/password|token|secret|cookie|session|code$/i.test(node.id)))
      .map(node => [node.id, node instanceof HTMLInputElement && ['checkbox', 'radio'].includes(node.type) ? node.checked : (node as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value])));
  const before = await snapshot();
  const rights = await readEditRights(form);
  await form.locator('#name').fill('Диспетчер насосной станции');
  await saveUser(page, id, form);
  await editUser(page, id);
  expect(await snapshot()).toEqual({ ...before, name: 'Диспетчер насосной станции' });
  expect(await readEditRights(form)).toEqual(rights);
  await form.locator('#form_cancel').click();
  const row = page.locator(`#table_option tr[rec_id="${id}"]`);
  await expect(row).toHaveAttribute('fl', permissionData.login.toLowerCase());
  await row.locator('td.group').click();
  const membership = page.locator('#form_edit_user_on_groups:visible');
  await expect(membership.locator(`tr[id="${permissionData.ids.group}"] td`).first()).toHaveClass(/\bcheck\b/);
  await membership.locator('#form_cancel').click();
  const baseline = await page.locator('#table_option tr[rec_id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('rec_id')));
  await deleteUser(page, id);
  expect(await page.locator('#table_option tr[rec_id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('rec_id')))).toEqual(expect.arrayContaining(baseline.filter(value => value !== id)));
});

test('Вход, отключение и смена пароля пользователя', { tag: [...tags, '@case-0135'] }, async ({ page, browser, permissionData }, info) => {
  test.setTimeout(150_000);
  if (!permissionData) throw new Error('Не создан временный пользователь');
  const credentials = { login: permissionData.login, password: permissionData.password };
  await test.step('Неверный пароль отклонён, правильный разрешён', async () => {
    await checkLogin(browser, { ...credentials, password: randomBytes(12).toString('hex') }, false, info, 'Неверный пароль');
    await checkLogin(browser, credentials, true, info, 'Первый вход');
  });
  await test.step('Отключение запрещает новый вход, включение возвращает его', async () => {
    await setEnabled(page, permissionData.ids.user, false);
    await checkLogin(browser, credentials, false, info, 'Отключённый пользователь');
    await setEnabled(page, permissionData.ids.user, true);
    await checkLogin(browser, credentials, true, info, 'Вход после включения');
  });
  await test.step('Новый пароль заменяет прежний', async () => {
    const replacement = randomBytes(12).toString('hex');
    const form = await editUser(page, permissionData.ids.user);
    await toggle(form, 'change_password', true);
    await form.locator('#password1').fill(replacement);
    await form.locator('#password2').fill(replacement);
    await saveUser(page, permissionData.ids.user, form);
    await checkLogin(browser, credentials, false, info, 'Прежний пароль');
    await checkLogin(browser, { ...credentials, password: replacement }, true, info, 'Новый пароль');
  });
});

test('Ошибки заполнения не создают пользователя', { tag: [...tags, '@case-0136'] }, async ({ page, permissionData }, info) => {
  test.setTimeout(120_000);
  if (!permissionData) throw new Error('Не создан временный пользователь');
  const password = randomBytes(12).toString('hex');
  const original = await editUser(page, permissionData.ids.user);
  const originalName = await original.locator('#name').inputValue();
  await original.locator('#form_cancel').click();
  for (const sample of [
    { title: 'Пустой логин', login: '', name: 'Оператор насосной', confirmation: password },
    { title: 'Пустое имя', login: 'op_' + randomBytes(4).toString('hex'), name: '', confirmation: password },
    { title: 'Несовпадающие пароли', login: 'op_' + randomBytes(4).toString('hex'), name: 'Оператор насосной', confirmation: randomBytes(12).toString('hex') },
    { title: 'Повторный логин', login: permissionData.login, name: 'Другой оператор', confirmation: password },
  ]) {
    await test.step(sample.title, async () => {
      await openUsers(page);
      if (sample.login && sample.login !== permissionData.login) await expect(page.locator(`#table_option tr[fl="${sample.login}"]`), 'Занятый логин не изменяем').toHaveCount(0);
      const beforeIds = await page.locator('#table_option tr[rec_id]').evaluateAll(rows => rows.map(row => row.getAttribute('rec_id')));
      await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click();
      const form = page.locator('#form_edit_user:visible');
      await form.locator('#login').fill(sample.login);
      await form.locator('#name').fill(sample.name);
      await form.locator('#password1').fill(password);
      await form.locator('#password2').fill(sample.confirmation);
      if (sample.title === 'Несовпадающие пароли') expect(await form.locator('#password1').inputValue() === await form.locator('#password2').inputValue()).toBe(false);
      const submitted = await submitCreation(page, form);
      const remains = await form.isVisible();
      if (!remains) await page.screenshot({ path: info.outputPath(sample.title + '.png') });
      expect.soft(remains, 'Некорректная форма не должна сохраняться').toBe(true);
      await info.attach(sample.title, { body: JSON.stringify({ submitted, formVisible: remains }), contentType: 'application/json' });
      await closeMessage(page);
      if (await form.isVisible()) await form.locator('#form_cancel').click();
      await openUsers(page);
      const afterIds = await page.locator('#table_option tr[rec_id]').evaluateAll(rows => rows.map(row => row.getAttribute('rec_id')));
      expect.soft(afterIds.filter(id => !beforeIds.includes(id)), 'Ошибка формы не создаёт даже частичную запись').toEqual([]);
      if (sample.login !== permissionData.login && sample.login) await expect.soft(page.locator(`#table_option tr[fl="${sample.login}"]`)).toHaveCount(0);
      await expect(page.locator(`#table_option tr[rec_id="${permissionData.ids.user}"]`)).toHaveAttribute('fl', permissionData.login.toLowerCase());
      if (sample.title === 'Повторный логин') {
        const fresh = await editUser(page, permissionData.ids.user);
        await expect(fresh.locator('#name')).toHaveValue(originalName);
        await fresh.locator('#form_cancel').click();
      }
    });
  }
  await test.step('Логин из трёх символов разрешён по Help', async () => {
    await openUsers(page);
    const login = 'u' + randomBytes(1).toString('hex');
    await expect(page.locator(`#table_option tr[fl="${login}"]`), 'Занятый логин не используем').toHaveCount(0);
    await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click();
    const form = page.locator('#form_edit_user:visible');
    await form.locator('#login').fill(login);
    await form.locator('#name').fill('Оператор короткого логина');
    await form.locator('#password1').fill(password);
    await form.locator('#password2').fill(password);
    await submitCreation(page, form);
    if (await form.isVisible()) await page.screenshot({ path: info.outputPath('Короткий логин.png') });
    await expect.soft(form, 'Help задаёт минимум три символа').toBeHidden({ timeout: 1000 });
    await closeMessage(page);
    if (await form.isVisible()) await form.locator('#form_cancel').click();
    await openUsers(page);
    await expect.soft(page.locator(`#table_option tr[fl="${login}"]`)).toHaveCount(1);
  });
});

test('Проект по умолчанию не обходит разрешения', { tag: [...tags, '@case-0137'] }, async ({ page, browser, permissionData, onCleanup }, info) => {
  test.setTimeout(120_000);
  if (!permissionData) throw new Error('Не создан временный пользователь');
  const form = await editUser(page, permissionData.ids.user);
  await expect(form.locator('#def_project_id')).toHaveValue(permissionData.ids.project);
  await form.locator('#form_cancel').click();
  await setPermissionProjectAccess(page, permissionData, 'user', false);
  await setPermissionProjectAccess(page, permissionData, 'group', false);
  const fresh = await editUser(page, permissionData.ids.user);
  await expect(fresh.locator('#def_project_id')).toHaveValue(permissionData.ids.project);
  await fresh.locator('#form_cancel').click();
  const context = await browser.newContext({ baseURL: bootstrapData.baseURL, ignoreHTTPSErrors: true });
  onCleanup(() => context.close());
  const operator = await context.newPage();
  await signIn(operator, permissionData);
  if ((await operator.locator('#prjName').allTextContents()).some(text => text.includes(projectName))) await operator.screenshot({ path: info.outputPath('Проект без разрешения.png') });
  await expect.soft(operator.locator('#prjName').filter({ hasText: projectName })).toHaveCount(0);
  const list = await operator.request.get('/select_projects/', { headers });
  expect(list.ok()).toBe(true);
  expect.soft((await list.text()).includes(permissionData.ids.project), 'Запрещённого проекта нет в списке').toBe(false);
  const route = `/?project_id=${permissionData.ids.project}`;
  await operator.goto(route);
  await expect.soft(operator.locator('#prjName').filter({ hasText: projectName })).toHaveCount(0);
  await setPermissionProjectAccess(page, permissionData, 'user', true);
  await operator.goto(route);
  await expect(operator.locator('#prjName')).toContainText(projectName);
});

test('Ответы редактора пользователя не раскрывают секреты', { tag: [...tags, '@case-0138'] }, async ({ page, browser, permissionData, onCleanup }, info) => {
  test.setTimeout(150_000);
  if (!permissionData) throw new Error('Не создан временный пользователь');
  const subject = newPermissionState(true);
  subject.ids.project = permissionData.ids.project;
  onCleanup(() => cleanupPermissions(page, subject));
  await createPermissionUser(page, subject, 'Оператор просмотра профиля');
  await setPermissionRights(page, permissionData, 'group', ['enable_edit_config', 'enable_edit_right']);
  const context = await browser.newContext({ baseURL: bootstrapData.baseURL, ignoreHTTPSErrors: true });
  onCleanup(() => context.close());
  const operator = await context.newPage();
  await signIn(operator, permissionData);
  const result = [];
  for (const route of ['/edit_users/', `/edit_user/${subject.ids.user}/`, '/edit_my_data/']) {
    const response = await operator.request.get(route, { headers, maxRedirects: 0 });
    expect(response.ok(), 'Разрешённое чтение является положительным контролем').toBe(true);
    // В результаты возвращаются только признаки, значения секретных полей не выводятся.
    const exposed = await operator.evaluate(html => {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const password = [...doc.querySelectorAll<HTMLInputElement>('input[type="password"]')].some(input => !!input.value && !/^[*•]+$/.test(input.value));
      const attributes = [...doc.querySelectorAll('tr[rec_id], #form_edit_user, #form_edit_my_data')].some(node =>
        [...node.attributes].some(attribute => /^(?:data-)?(?:password|password_hash|session_id|session_key|token|cookie)$/i.test(attribute.name) && !!attribute.value));
      return { password, attributes };
    }, await response.text());
    result.push({ route, status: response.status(), ...exposed });
    expect.soft(exposed.password, 'Пароль или его хеш не должен заполнять форму').toBe(false);
    expect.soft(exposed.attributes, 'Атрибуты строки/формы не должны содержать секреты').toBe(false);
  }
  await setPermissionRights(page, permissionData, 'group', []);
  for (const route of ['/edit_users/', `/edit_user/${subject.ids.user}/`]) {
    const response = await operator.request.get(route, { headers, maxRedirects: 0 });
    result.push({ route, status: response.status() });
    expect.soft(response.status(), 'Без права редактора административное чтение запрещено').toBe(403);
  }
  await info.attach('Доступ к полям пользователя', { body: JSON.stringify(result), contentType: 'application/json' });
});

for (const [mode, caseId] of [['disable', 'case-0139'], ['delete', 'case-0140']] as const) {
  test(mode === 'disable' ? 'Отключение пользователя отзывает открытый сеанс' : 'Удаление пользователя отзывает открытый сеанс', {
    tag: [...tags, '@session', `@${caseId}`],
  }, async ({ page, browser, playwright, permissionData, onCleanup }, info) => {
    test.setTimeout(150_000);
    if (!permissionData) throw new Error('Не создан временный пользователь');
    const deviceName = 'Источник состояния сеанса';
    const tagName = 'Уровень воды';
    const controlName = 'Давление';
    let deviceId = '';
    onCleanup(async () => {
      await page.goto('/');
      if (await page.locator('#logout').isVisible()) await signOut(page);
      await signInAsAdmin(page);
      await openProject(page, projectName);
      if (deviceId) {
        await openDeviceTree(page);
        const row = page.locator(`.devices_tree_title[node_id="${deviceId}"]`);
        if (await row.count()) {
          await expect(row).toHaveText(deviceName);
          await deleteVirtualDeviceIfPresent(page, deviceName);
        }
        await openDeviceTree(page);
        await expect(row).toHaveCount(0);
      }
    });
    await openProject(page, projectName);
    await openDeviceTree(page);
    const device = await ensureVirtualDevice(page, deviceName);
    deviceId = (await device.getAttribute('node_id'))!;
    await openDeviceTags(page, deviceName);
    const tag = await ensureVirtualTag(page, { id: 1, name: tagName, type: 'Float' });
    const tagId = (await tag.getAttribute('rec_id'))!;
    await expect(tag.locator('td[id^="v"]')).toHaveText('0');
    const control = await ensureVirtualTag(page, { id: 2, name: controlName, type: 'Float' });
    const controlId = (await control.getAttribute('rec_id'))!;
    await setTagWriteAccess(page, tag, 'user', true);
    const dataPage = await page.context().newPage();
    onCleanup(() => dataPage.close());
    await dataPage.goto('/');
    await openProject(dataPage, projectName);
    await openDeviceTree(dataPage);
    await openDeviceTags(dataPage, deviceName);
    const dataCell = dataPage.locator(`#table_option tr[rec_id="${tagId}"] td[id^="v"]`);
    const context = await browser.newContext({ baseURL: bootstrapData.baseURL, ignoreHTTPSErrors: true });
    onCleanup(() => context.close());
    const operator = await context.newPage();
    rememberCreated(operator, tagId);
    const values: number[] = [];
    let connections = 0;
    let closed = 0;
    operator.on('websocket', socket => {
      connections++;
      socket.on('close', () => { closed++; });
      socket.on('framereceived', frame => {
        try {
          const parsed = JSON.parse(typeof frame.payload === 'string' ? frame.payload : frame.payload.toString());
          for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
            if (message.cmd !== 'view_device_tag' || !message.data) continue;
            for (const value of Object.values(message.data) as { id?: string; v?: unknown; nv?: boolean }[]) {
              if (value && value.id === controlId && !value.nv) values.push(Number(value.v));
            }
          }
        } catch { /* Служебные не-JSON сообщения не являются значениями своего тега. */ }
      });
    });
    await signIn(operator, permissionData);
    await openProject(operator, projectName);
    await openDeviceTree(operator);
    await openDeviceTags(operator, deviceName);
    const cell = operator.locator(`#table_option tr[rec_id="${tagId}"] td[id^="v"]`);
    await expect(cell).toHaveText('0');
    const sourceWait = operator.waitForRequest(r => new URL(r.url()).pathname === `/set_value_tag/${tagId}/` && r.method() === 'POST');
    await setTagValue(operator, tagName, 1);
    const source = await sourceWait;
    const cookie = await source.headerValue('cookie');
    if (!cookie) throw new Error('Нет действующего Cookie положительного контроля');
    const stale = await playwright.request.newContext({ ignoreHTTPSErrors: true, extraHTTPHeaders: { Cookie: cookie }, timeout: 10_000 });
    onCleanup(() => stale.dispose());
    const readRoute = `${bootstrapData.baseURL}/edit_tags/${deviceId}/?project_id=${permissionData.ids.project}`;
    const before = await stale.get(readRoute, { headers, maxRedirects: 0 });
    expect(before.ok()).toBe(true);
    expect((await before.text()).includes(tagId)).toBe(true);
    const payload = JSON.parse(source.postData()!);
    const positive = await replayUiPost({ request: stale }, source, source.url(), Buffer.from(JSON.stringify({ ...payload, value: '2' })));
    expect(positive.ok()).toBe(true);
    await expect(cell).toHaveText('2');
    await expect(dataCell).toHaveText('2');
    const controlWait = dataPage.waitForRequest(r => new URL(r.url()).pathname === `/set_value_tag/${controlId}/` && r.method() === 'POST');
    await setTagValue(dataPage, controlName, 7);
    const controlSource = await controlWait;
    const controlPayload = JSON.parse(controlSource.postData()!);
    await expect.poll(() => values.includes(7), { timeout: 10_000 }).toBe(true);
    const start = values.length;
    let readStatus = 0;
    let writeStatus = 0;
    let disclosed = false;
    const probe = async () => {
      // Первые запросы после ответа мутации; отдельный тег WS не маскирует запрещённую запись.
      const [read, write, controlWrite] = await Promise.all([
        stale.get(readRoute, { headers, maxRedirects: 0 }),
        replayUiPost({ request: stale }, source, source.url(), Buffer.from(JSON.stringify({ ...payload, value: '3' }))),
        replayUiPost(dataPage, controlSource, controlSource.url(), Buffer.from(JSON.stringify({ ...controlPayload, value: '9' }))),
      ]);
      expect(controlWrite.ok()).toBe(true);
      await expect(dataPage.locator(`#table_option tr[rec_id="${controlId}"] td[id^="v"]`)).toHaveText('9');
      readStatus = read.status();
      writeStatus = write.status();
      disclosed = (await read.text()).includes(tagId);
      expect.soft(disclosed, 'Старый сеанс не должен получать список собственных тегов').toBe(false);
    };
    await expectTagValueUnchanged(dataCell, '2', async () => {
      if (mode === 'disable') await setEnabled(page, permissionData.ids.user, false, probe);
      else await deleteUser(page, permissionData.ids.user, probe);
    });
    // Положительный WS-контроль выше доказал подписку; это окно наблюдения запрета, не SLA.
    await page.waitForTimeout(3000);
    const received = values.slice(start).includes(9);
    if (disclosed || received) await operator.screenshot({ path: info.outputPath('Сеанс после отзыва.png') });
    expect.soft(received, 'Отозванный WebSocket не должен получать новое значение').toBe(false);
    await info.attach('Отзыв сеанса', { body: JSON.stringify({ mode, readStatus, disclosed, writeStatus, received, connections, closed }), contentType: 'application/json' });
    await checkLogin(browser, permissionData, false, info, 'Вход после отзыва');
  });
}
