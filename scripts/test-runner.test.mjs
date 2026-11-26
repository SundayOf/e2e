import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createTestRunner } from './test-runner.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'test-runner-'));
  mkdirSync(join(root, 'tests'));
  mkdirSync(join(root, 'docs'));
  const cases = ['case-0001', 'case-0002', 'case-0058'].map(id => ({ id, section: 'tags', purposes: ['functional'],
    description: id, cleanup: 'Cleanup', changesAccess: false,
    conditions: [{ condition: 'Initial state', expected: 'Expected state' }], preparation: 'Prepare',
    access: { user: { requires: ['project.access'], forbids: [], adminStages: [] },
      admin: { requires: ['administrator'], forbids: [], adminStages: [] } } }));
  writeFileSync(join(root, 'docs', 'cases.json'), JSON.stringify({ schemaVersion: 1, cases }));
  const cli = join(root, 'cli.mjs');
  writeFileSync(cli, `
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    if (args.includes('--list')) {
      appendFileSync('discovery-calls.txt', '1');
      if (existsSync('fail-discovery')) process.exit(1);
      const roles = ['user', 'admin'].filter(role => args.includes(role)).map(projectName => ({ projectName }));
      console.log(JSON.stringify({ suites: [{ specs: [
      { title: 'First', file: 'example.spec.ts', line: 4, tags: ['base','case-0001'], tests: roles },
      { title: 'Second', file: 'example.spec.ts', line: 4, tags: ['base','case-0002'], tests: roles },
      { title: 'Permissions', file: 'example.spec.ts', line: 12, tags: ['permissions','case-0058'], tests: [{projectName:'permissions'}] }
    ] }] })); }
    else if (existsSync('actual-cli.txt')) await import(readFileSync('actual-cli.txt', 'utf8'));
    else { console.log(JSON.stringify(args)); console.log(process.env._SCADA_REPORT_HISTORY_ROOT);
      if (existsSync('hold')) {
        await new Promise(resolve => setTimeout(resolve, 150));
        process.on('SIGINT', () => {
          console.log('Cleanup started');
          setTimeout(() => { writeFileSync('cleaned', 'yes'); console.log('Cleanup finished'); process.exit(130); }, 150);
        });
        setInterval(() => {}, 1000);
      } else await new Promise(resolve => setTimeout(resolve, 150)); }
  `);
  const runner = createTestRunner({ projectRoot: root, cli, historyRoot: join(root, 'history') });
  t.after(async () => {
    if (['running', 'stopping'].includes(runner.state().status)) {
      await runner.stop({ runId: runner.state().runId });
      await finished();
    }
    rmSync(root, { recursive: true, force: true });
  });
  const start = async values => {
    const role = values.role || 'user';
    const snapshot = await runner.catalog({ role });
    return runner.start({ role, version: snapshot.version, ...values });
  };
  const finished = async () => {
    for (let i = 0; i < 500 && ['starting', 'running', 'stopping'].includes(runner.state().status); i++) await setTimeout(20);
    return runner.state();
  };
  return { runner, root, start, finished };
}

test('Both role catalogs share discovery, refresh after source edits and retry failures', async t => {
  const { runner, root } = fixture(t);
  const calls = () => readFileSync(join(root, 'discovery-calls.txt'), 'utf8').length;
  const [user, admin] = await Promise.all(['user', 'admin'].map(role => runner.catalog({ role })));
  assert.equal(calls(), 1);
  assert.deepEqual(user.cases.map(item => item.project), ['user', 'user', 'permissions']);
  assert.deepEqual(admin.cases.map(item => item.project), ['admin', 'admin', 'permissions']);
  assert.notEqual(user.version, admin.version);
  await runner.catalog({ role: 'admin' });
  assert.equal(calls(), 1);
  writeFileSync(join(root, 'tests', 'changed.spec.ts'), 'changed');
  await runner.catalog({ role: 'user' });
  await runner.catalog({ role: 'admin' });
  assert.equal(calls(), 2);
  writeFileSync(join(root, 'tests', 'changed.spec.ts'), 'changed again');
  writeFileSync(join(root, 'fail-discovery'), 'yes');
  await assert.rejects(runner.catalog({ role: 'user' }));
  rmSync(join(root, 'fail-discovery'));
  await runner.catalog({ role: 'user' });
  await runner.catalog({ role: 'admin' });
  assert.equal(calls(), 4);
});

test('The runner selects stable IDs instead of ambiguous source lines', async t => {
  const { runner, root, start, finished } = fixture(t);
  const updates = [];
  const unsubscribe = runner.subscribe(() => updates.push(runner.state()));
  const catalog = await runner.catalog({ role: 'admin' });
  assert.equal(catalog.cases.length, 3);
  assert.equal(catalog.cases[0].location, catalog.cases[1].location);
  const started = await start({ role: 'admin', ids: ['case-0002'] });
  assert.equal(started.status, 'running');
  const done = await finished();
  assert.equal(done.status, 'passed');
  assert.match(done.output, /case-0002/);
  assert.doesNotMatch(done.output, /case-0001/);
  assert.match(done.output, /--headed/);
  assert.match(done.output, /--workers=1/);
  assert.match(done.output, /admin/);
  assert.ok(done.output.includes(join(root, 'history')));
  assert.equal(updates[0].status, 'starting');
  assert.equal(updates[0].count, 1);
  assert.equal(updates.at(-1).status, 'passed');
  assert.ok(updates.some(update => update.output.includes('case-0002')));
  assert.ok(updates.every((update, index) => index === 0 || update.revision > updates[index - 1].revision));
  unsubscribe();
});

test('Stopping is graceful, idempotent and scoped to the current run', async t => {
  const { runner, root, start, finished } = fixture(t);
  assert.equal(typeof runner.stop, 'function');
  await assert.rejects(runner.stop({ runId: 'missing' }), /не выполняется/);
  writeFileSync(join(root, 'hold'), 'yes');
  const run = await start({ ids: ['case-0001'] });
  await assert.rejects(runner.stop({ runId: 'stale' }), /изменился/);
  assert.equal((await runner.stop({ runId: run.runId })).status, 'stopping');
  assert.equal((await runner.stop({ runId: run.runId })).status, 'stopping');
  await assert.rejects(start({ ids: ['case-0002'] }), /уже/);
  const done = await finished();
  assert.equal(done.status, 'interrupted');
  assert.equal(done.exitCode, 130);
  assert.equal(readFileSync(join(root, 'cleaned'), 'utf8'), 'yes');
  assert.match(done.output, /Cleanup finished/);
  rmSync(join(root, 'hold'));
  const next = await start({ ids: ['case-0002'] });
  assert.notEqual(next.runId, run.runId);
  await assert.rejects(runner.stop({ runId: run.runId }), /изменился/);
  assert.equal((await finished()).status, 'passed');
});

test('Stopping actual Playwright runs after hooks and writes interrupted reports', async t => {
  const { runner, root, start, finished } = fixture(t);
  writeFileSync(join(root, 'actual-cli.txt'), pathToFileURL(resolve('node_modules/@playwright/test/cli.js')).href);
  writeFileSync(join(root, 'playwright.ui.config.ts'), `export default {
    testDir: './tests', projects: [{ name: 'user' }], timeout: 60000,
    reporter: [['json', { outputFile: 'result.json' }], ['html', { outputFolder: 'html', open: 'never' }]],
  };`);
  writeFileSync(join(root, 'tests', 'example.spec.ts'), `
    import { test } from ${JSON.stringify(resolve('node_modules/@playwright/test/index.js'))};
    import { writeFileSync } from 'node:fs';
    test.afterEach(async ({}, info) => {
      await new Promise(resolve => setTimeout(resolve, 100));
      writeFileSync('cleanup-' + info.title, 'done');
    });
    test('completed', { tag: ['@base', '@case-0001'] }, async () => {});
    test('interrupted', { tag: ['@base', '@case-0002'] }, async () => {
      writeFileSync('ready', 'yes');
      await new Promise(() => {});
    });
  `);
  const run = await start({ ids: ['case-0001', 'case-0002'] });
  for (let i = 0; i < 500; i++) {
    try { if (readFileSync(join(root, 'ready'), 'utf8') === 'yes') break; } catch {}
    if (i === 499) assert.fail(runner.state().output);
    await setTimeout(20);
  }
  await runner.stop({ runId: run.runId });
  assert.equal((await finished()).status, 'interrupted');
  assert.equal(readFileSync(join(root, 'cleanup-completed'), 'utf8'), 'done');
  assert.equal(readFileSync(join(root, 'cleanup-interrupted'), 'utf8'), 'done');
  const report = JSON.parse(readFileSync(join(root, 'result.json'), 'utf8'));
  assert.deepEqual(report.suites[0].specs.map(spec => spec.tests[0].results[0].status), ['passed', 'interrupted']);
  assert.ok(readFileSync(join(root, 'html', 'index.html'), 'utf8').includes('<html'));
});

test('The runner rejects invalid selections, stale catalog versions and concurrent starts', async t => {
  const { runner, root, start, finished } = fixture(t);
  await assert.rejects(runner.catalog({ role: 'unknown' }));
  await assert.rejects(start({ ids: [] }));
  await assert.rejects(start({ ids: ['case-0001'], headed: 'false' }));
  await assert.rejects(start({ ids: ['case-0001'], workers: 0 }));
  await assert.rejects(start({ ids: ['--config=foreign'] }));
  const before = await runner.catalog();
  writeFileSync(join(root, 'tests', 'changed.spec.ts'), 'changed');
  await assert.rejects(runner.start({ version: before.version, ids: ['case-0001'] }), /изменился/);
  const first = start({ ids: ['case-0001'] });
  await assert.rejects(start({ ids: ['case-0002'] }), /уже/);
  await first;
  await finished();
  await start({ ids: ['case-0058'], headed: false, workers: 3 });
  const done = await finished();
  assert.match(done.output, /permissions/);
  assert.doesNotMatch(done.output, /--headed/);
  assert.match(done.output, /--workers=3/);
});

test('Generated arguments select exactly the requested cases in actual Playwright discovery', async t => {
  const { start, finished } = fixture(t);
  await start({ ids: ['case-0001', 'case-0058'] });
  const done = await finished();
  const args = JSON.parse(done.output.split('\n')[0]);
  const { stdout } = await promisify(execFile)(process.execPath,
    ['node_modules/@playwright/test/cli.js', ...args, '--list', '--reporter=json']);
  const ids = [];
  function collect(suites) {
    for (const suite of suites) {
      for (const spec of suite.specs || []) ids.push(...spec.tags.filter(tag => /^case-/.test(tag)));
      collect(suite.suites || []);
    }
  }
  collect(JSON.parse(stdout).suites);
  assert.deepEqual(ids.sort(), ['case-0001', 'case-0058']);
});

test('Documentation and stable IDs cover every discovered case for both roles', async () => {
  const runner = createTestRunner();
  const docs = JSON.parse(readFileSync(new URL('../docs/cases.json', import.meta.url), 'utf8'));
  for (const role of ['user', 'admin']) {
    const catalog = await runner.catalog({ role });
    assert.deepEqual(catalog.cases.map(test => test.id).sort(), docs.cases.map(test => test.id).sort());
  }
});
