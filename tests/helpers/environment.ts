import type { Locator, Page } from '@playwright/test';
import { expect } from '@playwright/test';
import { bootstrapData } from './bootstrap-data';
import { openProject, signIn, signInAsAdmin, signOut, waitForIdle } from './scada';
import { preparationProblems, preparationRights, type PreparedState } from './environment-state';
import { newRecoveryJournal } from './recovery';
import { projectResourceKinds } from './recovery-resources';

async function forgetDeletedProjectData(page: Page, projectId: string) {
  const journal = newRecoveryJournal();
  const recorded = journal.read();
  if (![...recorded.resources, ...recorded.pending].some(item => projectResourceKinds.has(item.kind) && item.projectId && item.projectId !== projectId)) return;
  const release = journal.lock();
  try {
    const state = journal.read();
    const previousIds = [...new Set([...state.resources, ...state.pending]
      .filter(item => projectResourceKinds.has(item.kind) && item.projectId && item.projectId !== projectId)
      .map(item => item.projectId!))];
    if (!previousIds.length) return;
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/edit_projects/' && r.request().method() === 'GET');
    await page.locator('#panel_right [title="Проекты"]').click();
    const response = await loaded;
    expect(response.ok(), 'Нужно подтвердить отсутствие прежнего ID проекта перед изменением журнала').toBe(true);
    const missingIds = await page.evaluate(({ html, projectId, previousIds }) => {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      if (doc.querySelector('input[type="password"]') || doc.querySelectorAll(`#table_option tr[rec_id="${projectId}"]`).length !== 1) {
        throw new Error('Список проектов не подтвердил текущий ID. Журнал очистки сохранён.');
      }
      return previousIds.filter(id => !doc.querySelector(`#table_option tr[rec_id="${id}"]`));
    }, { html: await response.text(), projectId, previousIds });
    for (const previousId of missingIds) {
      for (const item of state.resources.filter(item => item.projectId === previousId && projectResourceKinds.has(item.kind))) journal.forget(item.kind, item.id);
      for (const item of state.pending.filter(item => item.projectId === previousId && projectResourceKinds.has(item.kind))) journal.cancel(item.token);
    }
  } finally { release(); }
}

async function readPreparedData(page: Page): Promise<PreparedState> {
  const { project, login, group } = bootstrapData;
  const empty = () => ({ id: '', rights: {} as Record<string, boolean>, projectAccess: false, panels: { alarms: false, events: false } });
  const state: PreparedState = { projectId: '', user: { ...empty(), member: false }, group: empty() };
  const list = async (title: string, route: string) => {
    await waitForIdle(page);
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === route && r.ok());
    await page.locator(`#panel_right [title="${title}"]`).click();
    await (await loaded).finished();
    await expect(page.locator('#table_option')).toBeVisible();
    await waitForIdle(page);
  };
  const id = async (row: Locator, title: string) => {
    const count = await row.count();
    if (count > 1) throw new Error(`Неоднозначные подготовленные данные: ${title}.`);
    if (!count) return '';
    const value = (await row.getAttribute('rec_id'))!;
    expect(value, `Некорректный ID: ${title}`).toMatch(/^(?:[a-f\d]{32}|[1-9]\d*)$/i);
    return value;
  };
  const flags = (form: Locator, user: boolean) => form.evaluate((node, ids) => Object.fromEntries(ids.map(id =>
    [id, (node.querySelector(`#${id}`) as HTMLInputElement | null)?.checked === true])),
    [...preparationRights, 'select_projects', ...(user ? ['enabled', 'enable_edit'] : [])]);
  const checked = async (cell: Locator) => await cell.count() === 1 && await cell.evaluate(node => node.classList.contains('check'));
  const panels = async (row: Locator) => {
    await row.locator('td.option').click();
    const form = page.locator('#form_edit_option_projects:visible');
    await expect(form).toBeVisible();
    const entry = form.locator(`tr[id="${state.projectId}"]`);
    const result = await entry.count() === 1
      ? { alarms: await checked(entry.locator('td, th').nth(2)), events: await checked(entry.locator('td, th').nth(3)) }
      : { alarms: false, events: false };
    await form.locator('#form_cancel').click();
    return result;
  };
  await signInAsAdmin(page);
  await list('Проекты', '/edit_projects/');
  state.projectId = await id(page.locator('#table_option tr[rec_id]').filter({ has: page.getByRole('cell', { name: project, exact: true }) }), 'проект');
  await list('Группы', '/edit_groups_users/');
  const groupRow = page.locator('#table_option tr[rec_id]').filter({ has: page.getByRole('cell', { name: group, exact: true }) });
  state.group.id = await id(groupRow, 'группа');
  if (state.group.id) {
    await groupRow.locator('td.edit').click();
    const form = page.locator('#form_edit_group_users:visible');
    await expect(form).toBeVisible();
    state.group.rights = await flags(form, false);
    await form.locator('#form_cancel').click();
    if (state.projectId) state.group.panels = await panels(groupRow);
  }
  await list('Пользователи', '/edit_users/');
  const userRow = page.locator(`#table_option tr[fl=${JSON.stringify(login.toLowerCase())}]`);
  state.user.id = await id(userRow, 'пользователь');
  if (state.user.id) {
    await userRow.locator('td.edit').click();
    const form = page.locator('#form_edit_user:visible');
    await expect(form).toBeVisible();
    state.user.rights = await flags(form, true);
    await form.locator('#form_cancel').click();
    if (state.group.id) {
      await userRow.locator('td.group').click();
      const membership = page.locator('#form_edit_user_on_groups:visible');
      await expect(membership).toBeVisible();
      state.user.member = await checked(membership.locator(`tr[id="${state.group.id}"] td`).first());
      await membership.locator('#form_cancel').click();
    }
    if (state.projectId) state.user.panels = await panels(userRow);
  }
  if (state.projectId) {
    await list('Проекты', '/edit_projects/');
    const projectRow = page.locator(`#table_option tr[rec_id="${state.projectId}"]`);
    for (const kind of ['user', 'group'] as const) {
      if (!state[kind].id) continue;
      await projectRow.locator(`td.${kind}`).click();
      const form = page.locator(`#form_edit_accept_on_${kind}s:visible`);
      await expect(form).toBeVisible();
      state[kind].projectAccess = await checked(form.locator(`tr[id="${state[kind].id}"] td`).first());
      await form.locator('#form_cancel').click();
    }
  }
  return state;
}

export async function inspectEnvironment(page: Page) {
  const state = await readPreparedData(page);
  const problems = preparationProblems(state);
  if (!problems.length) {
    await forgetDeletedProjectData(page, state.projectId);
    await signOut(page);
    try {
      await signIn(page, { login: bootstrapData.login, password: bootstrapData.password });
      await openProject(page, bootstrapData.project);
      await expect(page.locator('#panel_bottom'), 'Подготовленному пользователю доступна панель аварий и событий').toBeVisible();
    } catch {
      problems.push('Не удалось войти подготовленным пользователем или открыть проект с панелью. Проверьте PASSWORD, доступ и показ аварий/событий.');
    }
  }
  return { problems };
}
