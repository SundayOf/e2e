function escapePattern(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function testArguments(cases, { headed = true, workers = 1 } = {}) {
  const ids = [...new Set(cases.map(test => test.id))];
  const projects = [...new Set(cases.map(test => test.project))];
  return ['test', '--config', 'playwright.ui.config.ts', '--project', ...projects,
    '--grep', `@(?:${ids.map(escapePattern).join('|')})(?=\\s|$)`,
    ...(headed ? ['--headed'] : []), `--workers=${workers}`];
}

export function displayCommand(args) {
  return ['npx', 'playwright', ...args].map(value => /^[\w./:=@-]+$/.test(value)
    ? value : `'${value.replaceAll("'", "''")}'`).join(' ');
}
