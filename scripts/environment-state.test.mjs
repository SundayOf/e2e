import assert from 'node:assert/strict';
import { test } from 'node:test';
import { preparationProblems, preparationRights } from '../tests/helpers/environment-state.ts';

function prepared() {
  const rights = Object.fromEntries([...preparationRights, 'enabled', 'enable_edit', 'select_projects'].map(id => [id, true]));
  const access = id => ({ id, rights: { ...rights }, projectAccess: true, panels: { alarms: true, events: true } });
  return { projectId: 'project', user: { ...access('user'), member: true }, group: access('group') };
}

test('Готовность определяется текущими целевыми данными без эталона и описи', () => {
  assert.deepEqual(preparationProblems(prepared()), []);
});
test('Отсутствие каждой подготовленной записи блокирует запуск', () => {
  for (const kind of ['project', 'user', 'group']) {
    const state = prepared();
    if (kind === 'project') state.projectId = ''; else state[kind].id = '';
    assert.ok(preparationProblems(state).some(text => text.includes('Отсутствует')));
  }
});
test('Каждое обязательное право учитывает личное или групповое разрешение', () => {
  for (const id of [...preparationRights, 'select_projects']) {
    const state = prepared();
    state.user.rights[id] = false;
    assert.deepEqual(preparationProblems(state), []);
    state.group.rights[id] = false;
    assert.ok(preparationProblems(state).some(text => text.includes(id)));
  }
});
test('Личные права не требуют дублирования группой', () => {
  const state = prepared();
  for (const id of Object.keys(state.group.rights)) state.group.rights[id] = false;
  state.group.projectAccess = false;
  state.group.panels = { alarms: false, events: false };
  assert.deepEqual(preparationProblems(state), []);
});
test('Проверяются активность, редактирование профиля и членство', () => {
  for (const field of ['enabled', 'enable_edit']) {
    const state = prepared(); state.user.rights[field] = false;
    assert.ok(preparationProblems(state).length);
  }
  const state = prepared(); state.user.member = false;
  assert.ok(preparationProblems(state).some(text => text.includes('не состоит')));
});
test('Для проекта нужны доступ и обе панели через пользователя или целевую группу', () => {
  const state = prepared(); state.user.projectAccess = false; state.user.panels = { alarms: false, events: false };
  assert.deepEqual(preparationProblems(state), []);
  state.group.projectAccess = false; state.group.panels = { alarms: false, events: false };
  const problems = preparationProblems(state);
  assert.ok(problems.some(text => text.includes('доступа')));
  assert.ok(problems.some(text => text.includes('аварий')));
  assert.ok(problems.some(text => text.includes('событий')));
});
test('Посторонние флаги, 2FA и отображаемые имена не становятся эталонными требованиями', () => {
  const state = prepared(); state.user.rights.unrelated = false; state.user.rights.is_access_code = false;
  state.user.name = 'Другое имя'; state.group.name = 'Имя'; state.inventory = ['Не читается проверкой'];
  assert.deepEqual(preparationProblems(state), []);
});
