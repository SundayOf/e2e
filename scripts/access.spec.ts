import { expect, test } from '@playwright/test';
import { createServer } from 'node:http';
import { bootstrapData } from '../tests/helpers/bootstrap-data';
import { getTestGroup, openTestUserForm, readEditRights, restoreTestUserProfile, setTestGroup, setAlarmPanelVisibility, setEventPanelVisibility } from '../tests/helpers/access';

for (const mode of ['старый', 'новый'] as const) test(`Аварии и события включаются и выключаются независимо: ${mode} обработчик`, async ({ browser }) => {
  let panels = [false, false];
  let clicks: number[] = [];
  let saves = 0;
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (request.url === '/edit_users/') { response.end('{}'); return; }
    if (request.url === '/save_option_projects/') {
      let body = '';
      request.on('data', data => { body += data; });
      request.on('end', () => { const data = JSON.parse(body); panels = data.panels; clicks = data.clicks; saves++; response.end('{}'); });
      return;
    }
    if (request.url?.startsWith('/edit_option_projects/')) {
      response.end(`<div id="form_edit_option_projects"><table id="table_option_projects"><tr>
        <td>${bootstrapData.project}</td><td></td>${panels.map(enabled => `<td ${enabled ? 'class="check tbl"' : ''} onclick="this.dataset.clicks=String(Number(this.dataset.clicks||0)+1);${mode === 'старый' ? "this.className=this.className!=='check'?'check':''" : "this.className=this.classList.contains('check')?'uncheck tbl':'check tbl'"}"></td>`).join('')}</tr></table>
        <button id="form_cancel" onclick="this.parentElement.hidden=true">Отмена</button>
        <button id="form_ok" onclick="const cells=[...document.querySelectorAll('#table_option_projects td')].slice(2);fetch('/save_option_projects/',{method:'POST',body:JSON.stringify({panels:cells.map(cell=>cell.classList.contains('check')),clicks:cells.map(cell=>Number(cell.dataset.clicks||0))})}).then(()=>this.parentElement.hidden=true)">Сохранить</button></div>`);
      return;
    }
    response.end(`<div id="panel_right"><button title="Пользователи" onclick="fetch('/edit_users/')">Пользователи</button></div>
      <table id="table_option"><tr fl="${bootstrapData.login.toLowerCase()}"><td class="option" onclick="fetch('/edit_option_projects/user/').then(r=>r.text()).then(html=>document.querySelector('#form').innerHTML=html)">Настройки</td></tr></table><div id="form"></div>`);
  });
  await new Promise<void>(accept => server.listen(0, '127.0.0.1', accept));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server port');
  const context = await browser.newContext({ baseURL: `http://127.0.0.1:${address.port}` });
  try {
    const page = await context.newPage();
    await page.goto('/');
    await setAlarmPanelVisibility(page, true);
    expect(panels).toEqual([true, false]);
    expect(clicks).toEqual([1, 0]);
    await setAlarmPanelVisibility(page, true);
    expect(saves).toBe(1);
    await setEventPanelVisibility(page, true);
    expect(panels).toEqual([true, true]);
    await setAlarmPanelVisibility(page, false);
    expect(panels).toEqual([false, true]);
    expect(clicks).toEqual([mode === 'старый' ? 2 : 1, 0]);
    await setEventPanelVisibility(page, false);
    expect(panels).toEqual([false, false]);
    expect(clicks).toEqual([0, mode === 'старый' ? 2 : 1]);
    expect(saves).toBe(4);
  } finally {
    await context.close();
    await new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept()));
  }
});

test('Membership cleanup preserves other groups and saved profile permissions', async ({ browser }) => {
  const groupId = '1'.repeat(32);
  let enabled = true;
  let profileEditable = false;
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (request.url === '/edit_groups_users/') {
      response.end(`<table><tr rec_id="${groupId}"><td></td><td>${bootstrapData.group}</td></tr></table>`);
    } else if (request.url === '/save_user_on_groups/') {
      enabled = !enabled;
      response.end('{}');
    } else if (request.url === '/edit_users/') {
      response.end(JSON.stringify({ count: enabled ? 2 : 1, profileEditable }));
    } else if (request.url === '/edit_user/') {
      response.end('{}');
    } else if (request.url === '/save_user/') {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        profileEditable = JSON.parse(body).profileEditable;
        response.end('{}');
      });
    } else {
      response.end(`<!doctype html><meta charset="utf-8">
        <div id="panel_right"><button title="Пользователи" onclick="fetch('/edit_users/').then(r => r.json()).then(data => {
          document.querySelector('td.group').textContent = data.count;
          document.querySelector('#enable_edit').checked = data.profileEditable;
        })">Users</button></div>
        <table id="table_option"><tr fl="${bootstrapData.login.toLowerCase()}">
          <td class="group" onclick="fetch('/edit_user_on_groups/').then(() => document.querySelector('#form_edit_user_on_groups').hidden = false)">${enabled ? 2 : 1}</td>
          <td class="edit" onclick="fetch('/edit_user/').then(() => document.querySelector('#form_edit_user').hidden = false)">Edit</td>
        </tr></table>
        <div id="form_edit_user_on_groups" hidden><table><tr id="${groupId}"><td class="${enabled ? 'check' : 'uncheck'}"
          onclick="this.className = this.className === 'check' ? 'uncheck' : 'check'">Group</td></tr></table>
          <button id="form_cancel" onclick="this.parentElement.hidden = true">Cancel</button>
          <button id="form_ok" onclick="fetch('/save_user_on_groups/').then(() => {
            document.querySelector('td.group').textContent = document.querySelector('#form_edit_user_on_groups td').className === 'check' ? '2' : '1';
            this.parentElement.hidden = true;
          })">Save</button>
        </div>
        <div id="form_edit_user" hidden>
          <input id="name" value="Оператор"><input id="change_password" type="checkbox">
          ${['enable_edit', 'enable_edit_config', 'enable_edit_devices'].map(id => `<label><input type="checkbox" id="${id}"><span>${id}</span></label>`).join('')}
          <button id="form_cancel" onclick="this.parentElement.hidden = true">Cancel</button>
          <button id="form_ok" onclick="fetch('/save_user/', { method: 'POST', body: JSON.stringify({ profileEditable: document.querySelector('#enable_edit').checked }) }).then(() => this.parentElement.hidden = true)">Save</button>
        </div>`);
    }
  });
  await new Promise<void>(accept => server.listen(0, '127.0.0.1', accept));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture server did not start');
  const context = await browser.newContext({ baseURL: `http://127.0.0.1:${address.port}` });
  try {
    const page = await context.newPage();
    await page.goto('/');
    expect(await getTestGroup(page)).toBe(true);
    await setTestGroup(page, false);
    await expect(page.locator('td.group')).toHaveText('1');
    expect(await getTestGroup(page)).toBe(false);
    await setTestGroup(page, true);
    await expect(page.locator('td.group')).toHaveText('2');
    expect(await getTestGroup(page)).toBe(true);
    const form = await openTestUserForm(page);
    const original = { name: await form.locator('#name').inputValue(), rights: await readEditRights(form), profileEditable: true };
    await form.locator('#form_cancel').click();
    await restoreTestUserProfile(page, original);
    await openTestUserForm(page);
    await expect(form.locator('#enable_edit')).toBeChecked();
    expect(await readEditRights(form)).toEqual(original.rights);
    await form.locator('#form_cancel').click();
    await restoreTestUserProfile(page, { ...original, profileEditable: false });
    await openTestUserForm(page);
    await expect(form.locator('#enable_edit')).not.toBeChecked();
    expect(await readEditRights(form)).toEqual(original.rights);
  } finally {
    await context.close();
    await new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept()));
  }
});
