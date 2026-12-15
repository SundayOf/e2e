import { expect, type Locator, type Page } from '@playwright/test';
import { bootstrapData } from './bootstrap-data';
import { preparationRights } from './environment-state';
import { saveOwned } from './owned';
import { openProject, signIn, signInAsAdmin, signOut, waitForIdle } from './scada';

type Target = Pick<typeof bootstrapData, 'project' | 'login' | 'password' | 'group'>;
type Kind = 'project' | 'group' | 'user';
const lists = {
  project: { title: 'Проекты', path: '/edit_projects/', form: '#form_edit_project', save: '/save_project/', key: 'project_id' },
  group: { title: 'Группы', path: '/edit_groups_users/', form: '#form_edit_group_users', save: '/save_group_users/', key: 'group_id' },
  user: { title: 'Пользователи', path: '/edit_users/', form: '#form_edit_user', save: '/save_user/', key: 'user_id' },
};

export async function prepareEnvironment(page: Page, target: Target = bootstrapData) {
  if (!target.project.trim() || !target.group.trim() || target.login.trim().length < 4 || !target.password) {
    throw new Error('Для подготовки задайте PROJECT, TEST_GROUP, USER (не короче 4 символов) и PASSWORD в .env.');
  }
  if (target.login.toLowerCase() === bootstrapData.admin.login.toLowerCase()) throw new Error('Нельзя настраивать администратора как тестового пользователя.');
  if (target.project.trim().toLowerCase() === 'tank') throw new Error('Архивный проект Tank не используется для подготовки тестов.');
  const ids = { project: '', user: '', group: '' };
  const row = (kind: Kind) => page.locator(`#table_option tr[rec_id="${ids[kind]}"]`);
  const list = async (kind: Kind) => {
    await waitForIdle(page);
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === lists[kind].path && r.ok());
    await page.locator(`#panel_right [title="${lists[kind].title}"]`).click();
    await (await loaded).finished();
    await expect(page.locator('#table_option')).toBeVisible();
    await waitForIdle(page);
  };
  const save = async (form: Locator, path: string, changed: boolean) => {
    if (!changed) { await form.locator('#form_cancel').click(); return; }
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === 'POST');
    await form.locator('#form_ok').click();
    const response = await saved;
    expect(response.ok()).toBe(true);
    expect((await response.json()).error).toBeFalsy();
    await expect(form).toBeHidden();
  };
  const set = async (form: Locator, id: string, checked: boolean) => {
    const input = form.locator(`#${id}`);
    if (await input.isChecked() !== checked) await input.locator('..').locator('span').click();
    await expect(input).toBeChecked({ checked });
  };
  await signInAsAdmin(page);
  // Все совпадения проверяем до первой записи, чтобы не выбрать произвольный объект.
  for (const kind of ['project', 'group', 'user'] as const) {
    await list(kind);
    const found = kind === 'user'
      ? page.locator(`#table_option tr[fl=${JSON.stringify(target.login.toLowerCase())}]`)
      : page.locator('#table_option tr[rec_id]').filter({ has: page.getByRole('cell', { name: target[kind], exact: true }) });
    expect(await found.count(), `Нужно не более одного совпадения: ${lists[kind].title}`).toBeLessThanOrEqual(1);
    if (await found.count()) {
      ids[kind] = (await found.getAttribute('rec_id'))!;
      expect(ids[kind], 'Проверен ID перед изменением').toMatch(kind === 'user' ? /^(?:[a-f\d]{32}|[1-9]\d*)$/i : /^[a-f\d]{32}$/i);
    }
  }
  for (const kind of ['project', 'group', 'user'] as const) {
    await list(kind);
    const fresh = !ids[kind];
    if (fresh) await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click();
    else {
      if (kind === 'project') continue;
      await row(kind).locator('td.edit').click();
    }
    const form = page.locator(`${lists[kind].form}:visible`);
    await expect(form).toBeVisible();
    const before = await form.locator('input[type="checkbox"]').evaluateAll(nodes => nodes.map(node => (node as HTMLInputElement).checked));
    if (fresh) await form.locator('#name').fill(kind === 'user' ? 'Пользователь' : target[kind]);
    if (kind === 'user') {
      if (fresh) {
        await form.locator('#login').fill(target.login);
        await form.locator('#password1').fill(target.password);
        await form.locator('#password2').fill(target.password);
        await form.locator('#def_project_id').selectOption(ids.project);
      } else await expect(form.locator('#change_password'), 'Пароль существующего пользователя не меняем').not.toBeChecked();
    }
    let defaultChanged = false;
    if (kind !== 'project') {
      await set(form, 'enable_edit_config', true);
      await set(form, 'enable_edit_devices', false);
      for (const id of preparationRights.filter(id => !['enable_edit_config', 'enable_edit_devices'].includes(id))) await set(form, id, true);
      await set(form, 'enable_edit_devices', true);
      await set(form, 'select_projects', true);
      if (kind === 'user') {
        await set(form, 'enabled', true);
        await set(form, 'enable_edit', true);
        if (!['', '0', ids.project].includes(await form.locator('#def_project_id').inputValue())) {
          await form.locator('#def_project_id').selectOption(ids.project);
          defaultChanged = true;
        }
      }
    }
    const after = await form.locator('input[type="checkbox"]').evaluateAll(nodes => nodes.map(node => (node as HTMLInputElement).checked));
    if (fresh) {
      ids[kind] = await saveOwned(page, lists[kind].save, lists[kind].key, () => form.locator('#form_ok').click());
      await expect(form).toBeHidden();
    } else await save(form, `${lists[kind].save}${ids[kind]}/`, defaultChanged || JSON.stringify(before) !== JSON.stringify(after));
    await list(kind);
    await expect(row(kind)).toHaveCount(1);
    if (kind !== 'project') {
      await row(kind).locator('td.edit').click();
      const saved = page.locator(`${lists[kind].form}:visible`);
      for (const id of [...preparationRights, 'select_projects', ...(kind === 'user' ? ['enabled', 'enable_edit'] : [])]) await expect(saved.locator(`#${id}`)).toBeChecked();
      await saved.locator('#form_cancel').click();
    }
  }
  const enable = async (open: () => Promise<void>, selector: string, cells: () => Locator[], path: string) => {
    await open();
    const form = page.locator(`${selector}:visible`);
    let changed = false;
    for (const cell of cells()) {
      await expect(cell).toBeVisible();
      if (!await cell.evaluate(node => node.classList.contains('check'))) { await cell.click(); changed = true; }
      await expect(cell).toHaveClass(/\bcheck\b/);
    }
    await save(form, path, changed);
    await open();
    for (const cell of cells()) await expect(cell).toHaveClass(/\bcheck\b/);
    await page.locator(`${selector}:visible #form_cancel`).click();
  };
  await enable(async () => { await list('user'); await row('user').locator('td.group').click(); }, '#form_edit_user_on_groups',
    () => [page.locator(`#form_edit_user_on_groups:visible tr[id="${ids.group}"] td`).first()], `/save_user_on_groups/${ids.user}/`);
  for (const kind of ['user', 'group'] as const) {
    await enable(async () => { await list('project'); await row('project').locator(`td.${kind}`).click(); }, `#form_edit_accept_on_${kind}s`,
      () => [page.locator(`#form_edit_accept_on_${kind}s:visible tr[id="${ids[kind]}"] td`).first()], `/save_project_on_${kind}s/`);
    await enable(async () => { await list(kind); await row(kind).locator('td.option').click(); }, '#form_edit_option_projects',
      () => [2, 3].map(index => page.locator(`#form_edit_option_projects:visible tr[id="${ids.project}"]`).locator('td, th').nth(index)), '/save_option_projects/');
  }
  await signOut(page);
  try {
    await signIn(page, { login: target.login, password: target.password });
    await openProject(page, target.project);
    await expect(page.locator('#panel_bottom'), 'Подготовленному пользователю доступна панель аварий и событий').toBeVisible();
  } finally {
    if (await page.locator('#logout').isVisible()) await signOut(page);
  }
  return ids;
}
