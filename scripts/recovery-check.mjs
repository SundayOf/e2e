import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const [file, tag, target, role = 'user'] = process.argv.slice(2);
assert.ok(file && /^@[a-z\d-]+$/i.test(tag || '') && /^[a-z_]+$/.test(target || ''), 'Usage: node scripts/recovery-check.mjs tests/file.spec.ts @case-0001 resource_kind [user|admin|permissions]');
assert.ok(['user', 'admin', 'permissions'].includes(role));
const source = resolve(file);
const local = relative(resolve('tests'), source);
assert.ok(local && !isAbsolute(local) && local !== '..' && !local.startsWith(`..${sep}`) && local.endsWith('.spec.ts') && existsSync(source));
const stamp = `${new Date().toISOString().replace(/[-:.]/g, '')}-${randomUUID().slice(0, 8)}`;
const directory = resolve('reports', `recovery-check-${tag.slice(1)}-${stamp}`);
mkdirSync(directory);
const path = name => resolve(directory, name);
const modulePath = name => JSON.stringify(resolve(name).replaceAll('\\', '/'));
writeFileSync(path('playwright.config.ts'), `
  import base from ${modulePath('playwright.config.ts')};
  export default { ...base, testDir: '.', testMatch: ['scenario.spec.ts', 'residue.spec.ts'],
    workers: 1, retries: 0, projects: [{ name: ${JSON.stringify(role)}, metadata: { role: ${JSON.stringify(role)} } }] };
`);
writeFileSync(path('scenario.spec.ts'), `
  import { appendFileSync, writeFileSync } from 'node:fs';
  import { test } from ${modulePath('tests/helpers/test.ts')};
  import { RecoveryJournal } from ${modulePath('tests/helpers/recovery-journal.ts')};
  import { newPermissionState } from ${modulePath('tests/helpers/permissions.ts')};
  import ${JSON.stringify(source.replaceAll('\\', '/'))};
  if (process.env.SCADA_RECOVERY_INTERRUPT === '1') {
    test.beforeEach(({ page }) => {
      page.on('request', request => {
        const pathname = new URL(request.url()).pathname;
        if (request.method() === 'POST' && pathname.startsWith('/save_')) appendFileSync(${JSON.stringify(path('save-paths.log'))}, pathname + '\\n');
      });
    });
    const confirm = RecoveryJournal.prototype.confirm;
    RecoveryJournal.prototype.confirm = function (...args) {
      confirm.apply(this, args);
      const state = this.read();
      if (!state.resources.some(resource => resource.kind === ${JSON.stringify(target)})) return;
      const identities = [];
      {
        for (const secondary of [false, true]) {
          const ids = newPermissionState(secondary).journal.read();
          if (ids.user) identities.push({ kind: 'user', id: ids.user });
          if (ids.group) identities.push({ kind: 'group_users', id: ids.group });
        }
      }
      writeFileSync(${JSON.stringify(path('ready.json'))}, JSON.stringify({ file: this.file, pid: process.pid, ...state, identities }), { flag: 'wx' });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    };
  }
`);
writeFileSync(path('residue.spec.ts'), `
  import { expect, test } from '@playwright/test';
  import { readFileSync, writeFileSync } from 'node:fs';
  import { bootstrapData } from ${modulePath('tests/helpers/bootstrap-data.ts')};
  import { signInAsAdmin, openProject } from ${modulePath('tests/helpers/scada.ts')};
  import { resourceRows } from ${modulePath('tests/helpers/resource-capture.ts')};
  import { newRecoveryJournal } from ${modulePath('tests/helpers/recovery.ts')};
  const before = process.env.SCADA_RECOVERY_RESIDUE === 'before';
  test(before ? 'После прерывания собственные ID остаются на сервере' : 'После восстановления старые ID отсутствуют на сервере', async ({ page }) => {
    const state = JSON.parse(readFileSync(${JSON.stringify(path('ready.json'))}, 'utf8'));
    await signInAsAdmin(page);
    await openProject(page, bootstrapData.project);
    const evidence = [];
    for (const resource of [...state.resources, ...state.identities]) {
      const rows = await resourceRows(page.context(), bootstrapData.baseURL, resource);
      const present = rows.some(row => row.id === resource.id || row.id === resource.nodeId);
      evidence.push({ ...resource, present });
      expect(present, resource.kind + ': ' + resource.id).toBe(before);
    }
    if (!before) expect(newRecoveryJournal().read()).toEqual({ pending: [], resources: [] });
    writeFileSync(before ? ${JSON.stringify(path('before.json'))} : ${JSON.stringify(path('after.json'))}, JSON.stringify(evidence, null, 2));
  });
`);

const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
const config = path('playwright.config.ts');
const grep = `${tag}(?=\\s|$)`;
const listed = spawnSync(process.execPath, [cli, 'test', 'scenario.spec.ts', '--config', config, '--grep', grep, '--list', '--reporter=json'], { encoding: 'utf8' });
assert.equal(listed.status, 0, listed.stderr);
const listing = JSON.parse(listed.stdout);
let selected = 0;
const count = suites => {
  for (const suite of suites) {
    for (const spec of suite.specs || []) selected += spec.tests.length;
    count(suite.suites || []);
  }
};
count(listing.suites);
assert.equal(selected, 1, 'Select exactly one existing test');
writeFileSync(path('selection.json'), listed.stdout);
const runs = {};
function run(phase, scenario, extra = {}) {
  const id = `${new Date().toISOString().replace(/[-:.]/g, '')}-${randomUUID().slice(0, 8)}`;
  runs[phase] = id;
  writeFileSync(path('runs.json'), JSON.stringify(runs, null, 2));
  const child = spawn(process.execPath, [cli, 'test', scenario ? 'scenario.spec.ts' : 'residue.spec.ts', '--config', config,
    ...(scenario ? ['--grep', grep] : []), '--headed', '--workers=1'], {
    env: { ...process.env, _SCADA_REPORT_RUN_ID: id, SCADA_RECOVERY_INTERRUPT: '0', ...extra }, windowsHide: true,
  });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => appendFileSync(path(`${phase}.log`), data));
  return { child, completed: new Promise((accept, reject) => { child.once('error', reject); child.once('close', accept); }) };
}
function reportOnlyFailure(log, hasEvidence) {
  return (!/Running \d+ tests?/.test(log) && log.includes('Report run is active or mutex port') && log.includes('EADDRINUSE')) ||
    (hasEvidence && log.includes('HistoryReporter.onExit') && /EPERM:.*rename/.test(log));
}
assert.equal(reportOnlyFailure('Report run is active or mutex port: EADDRINUSE', false), true);
assert.equal(reportOnlyFailure('Running 1 test\nReport run is active or mutex port: EADDRINUSE', false), false);
assert.equal(reportOnlyFailure('EPERM: rename\nHistoryReporter.onExit', true), true);
assert.equal(reportOnlyFailure('EPERM: rename\nHistoryReporter.onExit', false), false);
assert.equal(reportOnlyFailure('AssertionError: old ID still exists', true), false);
async function inspect(phase) {
  const extra = { SCADA_RECOVERY_RESIDUE: phase };
  let probe = run(phase, false, extra);
  let code = await probe.completed;
  if (code !== 0 && reportOnlyFailure(readFileSync(path(`${phase}.log`), 'utf8'), existsSync(path(`${phase}.json`)))) {
    runs[`${phase}ReportError`] = runs[phase];
    console.log(`[recovery] Report infrastructure failed; retrying only ${phase} inspection once`);
    await setTimeout(500);
    probe = run(phase, false, extra);
    code = await probe.completed;
  }
  return code;
}
console.log(`[recovery] ${file} ${tag} -> ${directory}`);
const initial = run('interrupted', true, { SCADA_RECOVERY_INTERRUPT: '1' });
let failure;
let killed;
try {
  const deadline = Date.now() + 240000;
  while (!existsSync(path('ready.json')) && initial.child.exitCode === null && initial.child.signalCode === null && Date.now() < deadline) await setTimeout(100);
  assert.ok(existsSync(path('ready.json')), 'Test did not reach confirmed creation; see interrupted.log');
  const state = JSON.parse(readFileSync(path('ready.json'), 'utf8'));
  assert.equal(state.pending.length, 0);
  console.log('[recovery] Confirmed own resources:', state.resources.map(resource => resource.kind).join(', '));
} catch (error) { failure = error; }
finally {
  if (initial.child.exitCode === null && initial.child.signalCode === null) {
    killed = process.platform === 'win32'
      ? spawnSync('taskkill', ['/PID', String(initial.child.pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8' })
      : { status: initial.child.kill('SIGKILL') ? 0 : 1 };
    assert.equal(killed.status, 0, 'Could not terminate own diagnostic process tree');
  }
  await initial.completed;
}
if (!failure) {
  if (await inspect('before') !== 0) failure = new Error('Old IDs must exist before recovery; see before.log');
}
if (existsSync(path('ready.json'))) {
  const { pid } = JSON.parse(readFileSync(path('ready.json'), 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  let alive = true;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code !== 'ESRCH') throw error; alive = false; break; }
    await setTimeout(100);
  }
  assert.equal(alive, false, 'Interrupted worker must exit before retrying its recovery lock');
}
const rerun = run('recovered', true);
const recoveredCode = await rerun.completed;
assert.equal(recoveredCode, 0, 'The same case must pass after recovery; see recovered.log');
if (!existsSync(path('ready.json'))) throw failure;
const afterCode = await inspect('after');
assert.equal(afterCode, 0, 'Old IDs must be absent; see after.log');
const manifest = id => JSON.parse(readFileSync(resolve('reports/history/runs', id, 'run.json'), 'utf8'));
assert.equal(manifest(runs.interrupted).status, 'interrupted');
assert.equal(manifest(runs.recovered).status, 'passed');
if (failure) throw failure;
const beforeRows = JSON.parse(readFileSync(path('before.json'), 'utf8'));
const afterRows = JSON.parse(readFileSync(path('after.json'), 'utf8'));
assert.equal(beforeRows.length, afterRows.length);
assert.ok(beforeRows.every(row => row.present) && afterRows.every(row => !row.present));
writeFileSync(path('verification.json'), JSON.stringify({ file, tag, target, role, runs, interruptedPid: initial.child.pid,
  taskkillStatus: killed.status, oldIdsChecked: beforeRows.length, oldIdsPresentBefore: true, oldIdsAbsentAfter: true, journalEmpty: true }, null, 2));
console.log(`[recovery] PASS: ${tag}; ${beforeRows.length} old IDs checked; interrupted/passed in history`);
