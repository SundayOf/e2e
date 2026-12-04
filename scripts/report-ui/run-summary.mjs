export function runTitle(run) {
  const titles = run.selection?.length ? run.selection : (run.tests || []).map(test => test.title);
  const total = run.total ?? titles.length;
  if (total === 1) return titles[0] || (run.name !== 'Полная база' && run.name) || 'Выборочные проверки';
  if (total || run.name === 'Полная база') return 'Выборочные проверки';
  return run.name || 'Выборочные проверки';
}

export function sectionTags(element, sections = []) {
  const group = element('div', undefined, 'run-sections');
  group.setAttribute('aria-label', 'Разделы');
  group.hidden = !sections.length;
  for (const section of sections) {
    const color = [...section].reduce((sum, character) => (sum + character.codePointAt(0)) % 6, 0);
    group.append(element('span', section, `run-section section-color-${color}`));
  }
  return group;
}
