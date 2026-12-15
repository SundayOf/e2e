export const preparationRights = ['config', 'projects', 'right', 'menu', 'devices', 'mnemonics', 'alarms', 'trends', 'reports', 'planners', 'linkers', 'maps', 'files'].map(name => `enable_edit_${name}`);

type Access = { id: string; rights: Record<string, boolean>; projectAccess: boolean; panels: { alarms: boolean; events: boolean } };
export type PreparedState = {
  projectId: string;
  user: Access & { member: boolean };
  group: Access;
};

export function preparationProblems(state: PreparedState): string[] {
  const problems: string[] = [];
  if (!state.projectId) problems.push('Отсутствует подготовленный проект.');
  if (!state.user.id) problems.push('Отсутствует подготовленный пользователь.');
  if (!state.group.id) problems.push('Отсутствует подготовленная группа.');
  if (!state.user.id) return problems;
  if (!state.user.rights.enabled) problems.push('Подготовленный пользователь отключён.');
  if (!state.user.rights.enable_edit) problems.push('Нет права редактировать профиль подготовленного пользователя.');
  if (state.group.id && !state.user.member) problems.push('Пользователь не состоит в подготовленной группе.');
  const throughGroup = !!state.group.id && state.user.member;
  const missing = [...preparationRights, 'select_projects'].filter(id => !state.user.rights[id] && !(throughGroup && state.group.rights[id]));
  if (missing.length) problems.push('Не хватает прав подготовленного пользователя или группы: ' + missing.join(', ') + '.');
  if (state.projectId) {
    if (!state.user.projectAccess && !(throughGroup && state.group.projectAccess)) problems.push('Нет доступа к подготовленному проекту.');
    for (const [panel, title] of [['alarms', 'аварий'], ['events', 'событий']] as const) {
      if (!state.user.panels[panel] && !(throughGroup && state.group.panels[panel])) problems.push(`Не включён показ ${title} в подготовленном проекте.`);
    }
  }
  return problems;
}
