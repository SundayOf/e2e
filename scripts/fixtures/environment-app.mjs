export async function mockApp(page, mode) {
  const rights = ['config', 'projects', 'right', 'menu', 'devices', 'mnemonics', 'alarms', 'trends', 'reports', 'planners', 'linkers', 'maps', 'files'].map(name => 'enable_edit_' + name);
  const target = { project: 'Проект подготовки', group: 'Группа подготовки', login: 'prepared_user', password: 'fake-user-password' };
  const ids = { project: mode === 'numeric-project' ? '796' : 'a'.repeat(32), group: 'b'.repeat(32), user: 'c'.repeat(32), foreign: 'f'.repeat(32) };
  const flags = value => Object.fromEntries([...rights, 'select_projects', 'is_access_code', 'enabled', 'enable_edit', 'change_password'].map(id => [id, value]));
  const state = { login: '', writes: [], objects: ['Существующий объект'],
    projectObjects: { [ids.foreign]: ['Существующая схема'], [ids.project]: ['Тестовая схема'] },
    project: [{ id: ids.foreign, name: 'Другой проект' }],
    group: [{ id: ids.foreign, name: 'Другая группа', flags: flags(false) }],
    user: [{ id: ids.foreign, login: 'foreign_user', name: 'Другой пользователь', password: 'unchanged', flags: flags(false), defaultProjectId: '0' }],
    membership: { [ids.foreign]: true, [ids.group]: false },
    access: { user: { [ids.foreign]: true, [ids.user]: false }, group: { [ids.foreign]: true, [ids.group]: false } },
    panels: { user: { [ids.foreign]: [true, false], [ids.project]: [false, false] }, group: { [ids.foreign]: [false, true], [ids.project]: [false, false] } },
  };
  if (!['missing', 'late-project'].includes(mode)) {
    state.project.push({ id: ids.project, name: target.project });
    state.group.push({ id: ids.group, name: target.group, flags: { ...flags(false), is_access_code: true } });
    state.user.push({ id: ids.user, login: target.login, name: 'Прежнее имя', password: mode === 'wrong-password' ? 'different-password' : target.password,
      flags: { ...flags(false), is_access_code: true }, defaultProjectId: '0' });
  }
  const duplicates = mode === 'duplicate-all' ? ['project', 'group', 'user']
    : mode.startsWith('duplicate-') ? [mode.slice(10)]
    : ['delete-failed', 'delete-kept'].includes(mode) ? ['project'] : [];
  for (const kind of duplicates) {
    const original = state[kind].find(row => row.id === ids[kind]);
    const id = ({ project: 'd', group: 'e', user: '9' })[kind].repeat(32);
    state[kind].push({ ...original, flags: { ...original.flags }, id });
    if (kind === 'project') {
      state.projectObjects[id] = ['Другая тестовая схема'];
      for (const type of ['user', 'group']) state.panels[type][id] = [false, false];
    }
  }
  let serial = 16;
  let projectReads = 0;
  let deleteFailed = false;
  const formId = kind => ({ project: 'form_edit_project', user: 'form_edit_user', group: 'form_edit_group_users' })[kind];
  const listPath = kind => ({ project: '/edit_projects/', user: '/edit_users/', group: '/edit_groups_users/' })[kind];
  const savePath = kind => ({ project: 'save_project', user: 'save_user', group: 'save_group_users' })[kind];
  const checkbox = (id, checked) => `<div><input id="${id}" type="checkbox" ${checked ? 'checked' : ''}><span onclick="const i=this.previousElementSibling;i.checked=!i.checked">${id}</span></div>`;
  const cell = (id, checked, text = '') => `<tr id="${id}"><td class="${checked ? 'check' : 'uncheck'} tbl" onclick="this.classList.toggle('check');this.classList.toggle('uncheck')"></td><td>${text}</td></tr>`;
  const list = kind => `<div id="header_main"><button class="btn_add" onclick="edit('${kind}','')">+Добавить</button></div><table id="table_option">${state[kind].map(row => `<tr rec_id="${row.id}" ${kind === 'user' ? `fl="${row.login.toLowerCase()}"` : ''}><td></td><td>${kind === 'user' ? row.login : row.name}</td>${kind === 'user' ? `<td>${row.name}</td>` : ''}${row.extra ? `<td>${row.extra}</td>` : ''}<td class="edit" onclick="edit('${kind}','${row.id}')">Редактировать</td>${kind === 'user' ? `<td class="group" onclick="rel('membership','${row.id}')">Группы</td>` : ''}${kind === 'project' ? ['user', 'group'].map(type => `<td class="${type}" onclick="rel('access-${type}','${row.id}')">${type}</td>`).join('') : `<td class="option" onclick="rel('panels-${kind}','${row.id}')">Параметры</td>`}</tr>`).join('')}</table>`;
  const form = (kind, id) => {
    const row = state[kind].find(row => row.id === id);
    const values = row?.flags || flags(false);
    const required = kind === 'user' ? [...rights, 'select_projects', 'is_access_code', 'enabled', 'enable_edit', 'change_password'] : [...rights, 'select_projects', 'is_access_code'];
    return `<div id="${formId(kind)}"><input id="name" value="${row?.name || ''}">${kind === 'user' ? `<input id="login" value="${row?.login || ''}"><input id="password1" type="password"><input id="password2" type="password"><select id="def_project_id"><option value="0">Не задан</option>${state.project.map(project => `<option value="${project.id}" ${row?.defaultProjectId === project.id ? 'selected' : ''}>${project.name}</option>`).join('')}</select>` : ''}${kind === 'project' ? '' : required.map(name => checkbox(name, values[name])).join('')}<button id="form_ok" onclick="save('${kind}','${id}')">Ок</button><button id="form_cancel" onclick="document.querySelector('#forms').replaceChildren()">Отмена</button></div>`;
  };
  const relation = (type, owner) => {
    const [category, kind] = type.split('-');
    const id = category === 'membership' ? 'form_edit_user_on_groups' : category === 'access' ? `form_edit_accept_on_${kind}s` : 'form_edit_option_projects';
    const rows = category === 'membership' ? state.group.map(group => cell(group.id, state.membership[group.id], group.name)).join('')
      : category === 'access' ? state[kind].map(row => cell(row.id, state.access[kind][row.id], row.name)).join('')
      : state.project.map(project => `<tr id="${project.id}"><td></td><th>${project.name}</th>${state.panels[kind][project.id].map(value => `<td class="${value ? 'check' : 'uncheck'} tbl" onclick="this.classList.toggle('check');this.classList.toggle('uncheck')"></td>`).join('')}</tr>`).join('');
    return `<div id="${id}"><table id="${category === 'panels' ? 'table_option_projects' : 'choices'}">${rows}</table><button id="form_ok" onclick="saveRel('${type}','${owner}')">Ок</button><button id="form_cancel" onclick="document.querySelector('#forms').replaceChildren()">Отмена</button></div>`;
  };
  const shell = `<div id="div_msg" hidden></div><div id="panel_right">${[['Проекты', 'project'], ['Пользователи', 'user'], ['Группы', 'group']].map(([title, kind]) => `<button title="${title}" onclick="list('${kind}')">${title}</button>`).join('')}</div><button title="Выбор проекта" onclick="selectProjects()">Выбор проекта</button><div id="prjName"></div><button id="logout" onclick="document.querySelector('#my_confirm').hidden=false">Выход</button><div id="my_confirm" hidden>Вы действительно хотите выйти?<button id="btn_ok_confirm" onclick="location.href='/login/'">Ок</button></div><div id="content"></div><div id="forms"></div><div id="panel_bottom">Аварии и события</div>${mode === 'hidden' ? `<div hidden><table id="table_option"><tr rec_id="${ids.project}"><td>${target.project}</td></tr><tr rec_id="${ids.group}"><td>${target.group}</td></tr><tr rec_id="${ids.user}" fl="${target.login}"><td>${target.login}</td></tr></table></div>` : ''}`;
  const login = '<input aria-label="Логин" id="login"><input type="password" id="password"><button onclick="login()">Вход</button>';
  const script = `<script>
    window.os={vars:{keyup:{timer:false}}};
    async function put(path,data){const r=await fetch(path,{method:'POST',body:JSON.stringify(data)});return r.json()}
    async function load(path,target){document.querySelector(target).innerHTML=await (await fetch(path)).text()}
    async function list(kind){window.kind=kind;await load(({project:'/edit_projects/',user:'/edit_users/',group:'/edit_groups_users/'})[kind],'#content')}
    async function edit(kind,id){await load('/form/'+kind+'/'+id,'#forms')}
    async function rel(type,id){await load('/relation/'+type+'/'+id,'#forms')}
    async function save(kind,id){const form=document.querySelector('#forms');const data={};for(const input of form.querySelectorAll('input,select'))data[input.id]=input.type==='checkbox'?input.checked:input.value;const result=await put('/'+({project:'save_project',user:'save_user',group:'save_group_users'})[kind]+'/'+id+'/',data);if(!result.error){form.replaceChildren();await list(kind)}}
    async function saveRel(type,id){const rows=[...document.querySelectorAll('#forms tr[id]')].map(row=>({id:row.id,values:[...row.querySelectorAll('td')].filter(cell=>cell.classList.contains('check')||cell.classList.contains('uncheck')).map(cell=>cell.classList.contains('check'))}));const path=type==='membership'?'/save_user_on_groups/'+id+'/':type.startsWith('access-')?'/save_project_on_'+type.slice(7)+'s/':'/save_option_projects/';const result=await put(path,{type,id,rows});if(!result.error)document.querySelector('#forms').replaceChildren()}
    async function login(){const result=await put('/login-submit/',{login:document.querySelector('#login').value,password:document.querySelector('#password').value});if(!result.error)location.href='/'}
    async function selectProjects(){await load('/select_projects/','#content')}
    function choose(name){document.querySelector('#prjName').textContent=name}
  </script>`;
  await page.route('http://prepare.test/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const data = request.method() === 'POST' ? JSON.parse(request.postData() || '{}') : {};
    const html = body => route.fulfill({ contentType: 'text/html; charset=utf-8', body });
    const json = body => route.fulfill({ json: body });
    if (path === '/login/') { state.login = ''; return html(login + script); }
    if (path === '/') return html((state.login ? shell : login) + script);
    if (path === '/login-submit/') {
      const user = state.user.find(row => row.login === data.login);
      const valid = data.login === 'mock_admin' && data.password === 'fake-admin-password' || user && user.password === data.password && user.flags.enabled;
      if (valid) state.login = data.login;
      return json({ error: valid ? '' : 'Неверные данные' });
    }
    const kind = ['project', 'user', 'group'].find(kind => listPath(kind) === path);
    if (kind) {
      if (kind === 'project' && ++projectReads === 2 && mode === 'late-project') state.project.push({ id: ids.project, name: target.project });
      return html(list(kind));
    }
    if (path.startsWith('/form/')) { const [, , kind, id] = path.split('/'); return html(form(kind, id)); }
    if (path.startsWith('/relation/')) { const [, , type, owner] = path.split('/'); return html(relation(type, owner)); }
    if (path === '/select_projects/') return html(`<table id="table_option">${state.project.map(project => `<tr><td class="upload" onclick="choose('${project.name}')">${project.name}</td></tr>`).join('')}</table>`);
    const deletedKind = ({ '/delete_project/': 'project', '/delete_user/': 'user', '/delete_group_users/': 'group' })[path];
    if (deletedKind) {
      state.writes.push({ path, data });
      if (mode === 'delete-failed' && !deleteFailed) { deleteFailed = true; return json({ error: 'Удаление отклонено', ids: [] }); }
      if (mode === 'delete-kept') return json({ error: '', ids: data.ids });
      state[deletedKind] = state[deletedKind].filter(row => !data.ids.includes(row.id));
      for (const id of data.ids) {
        if (deletedKind === 'project') {
          delete state.projectObjects[id];
          for (const type of ['user', 'group']) delete state.panels[type][id];
        } else {
          delete state.access[deletedKind][id];
          if (deletedKind === 'group') delete state.membership[id];
        }
      }
      return json({ error: '', ids: data.ids });
    }
    const savedKind = ['project', 'user', 'group'].find(kind => path.startsWith('/' + savePath(kind) + '/'));
    if (savedKind) {
      const id = path.split('/')[2];
      let row = state[savedKind].find(row => row.id === id);
      const created = !row;
      if (created) {
        ids[savedKind] = (++serial).toString(16).padStart(32, '0');
        row = { id: ids[savedKind], flags: flags(false) }; state[savedKind].push(row);
        if (savedKind === 'project') {
          state.projectObjects[row.id] = [];
          for (const type of ['user', 'group']) state.panels[type][row.id] = [false, false];
        } else {
          state.access[savedKind][row.id] = false;
          if (savedKind === 'group') state.membership[row.id] = false;
        }
      }
      row.name = data.name;
      if (savedKind === 'user') {
        row.login = data.login;
        row.defaultProjectId = data.def_project_id;
        if (created || data.change_password) row.password = data.password1;
      }
      for (const key of Object.keys(row.flags)) if (typeof data[key] === 'boolean') row.flags[key] = data[key];
      state.writes.push({ path, data });
      return json({ [savedKind + '_id']: row.id });
    }
    if (path.startsWith('/save_')) {
      state.writes.push({ path, data });
      for (const row of data.rows) {
        if (data.type === 'membership') state.membership[row.id] = row.values[0];
        else if (data.type.startsWith('access-')) state.access[data.type.slice(7)][row.id] = row.values[0];
        else state.panels[data.type.slice(7)][row.id] = row.values;
      }
      return json({ error: '' });
    }
    throw new Error('Unexpected mocked request: ' + request.method() + ' ' + path);
  });
  return { state, target, ids, rights };
}
