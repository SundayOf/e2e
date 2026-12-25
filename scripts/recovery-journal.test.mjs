import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { RecoveryJournal } from '../tests/helpers/recovery-journal.ts';
import { cleanupOrder, creation, resourceList, resourceMetadata, resourceSelector, resourceContainer } from '../tests/helpers/recovery-resources.ts';

const scope = { baseURL: 'http://localhost:8080', project: 'autotest', admin: 'operator' };
const id = '1'.repeat(32);

test('Linked files are removed after dependent mnemonics', () => {
  assert.ok(cleanupOrder.includes('file_item'));
  assert.ok(cleanupOrder.indexOf('file_item') > cleanupOrder.indexOf('mnemonic'));
});

test('Owned alarm styles retain their IDs and follow alarms in cleanup', t => {
  const journal = new RecoveryJournal(fixture(t), scope);
  const kind = 'alarms_critical_options';
  assert.equal(creation('/save_alarms_critical_options/0/', {}), kind);
  assert.equal(creation('/save_alarms_critical_options/12/', {}), undefined);
  assert.equal(resourceList({ kind }), '/list_alarms_critical_options/');
  assert.equal(resourceSelector({ kind }), '#table_edit_critical_options tr[rec_id]');
  assert.equal(resourceContainer(kind), '#table_edit_critical_options');
  journal.confirm(journal.begin(kind, ['11'], { name: 'Стиль' }), '12');
  assert.equal(journal.read().resources[0].id, '12');
  assert.throws(() => journal.confirm(journal.begin(kind, ['13'], {}), '13'), /existing/i);
  journal.cancel(journal.read().pending[0].token);
  assert.ok(cleanupOrder.indexOf(kind) > cleanupOrder.indexOf('alarm'));
});

test('Report templates retain their ID and are removed after dependent reports', t => {
  const journal = new RecoveryJournal(fixture(t), scope);
  assert.equal(creation('/save_template//', { name: 'Шаблон' }), 'template');
  assert.equal(creation(`/save_template/${id}/`, { name: 'Шаблон 2' }), undefined);
  assert.equal(resourceList({ kind: 'template' }), '/edit_templates/');
  journal.confirm(journal.begin('template', [], { name: 'Шаблон' }), id);
  assert.equal(journal.read().resources[0].id, id);
  assert.ok(cleanupOrder.indexOf('template') > cleanupOrder.indexOf('report'));
});

test('Excel files retain ownership and precede their report in cleanup', t => {
  const directory = fixture(t);
  const journal = new RecoveryJournal(directory, scope);
  assert.equal(creation('/create_report/' + id + '/', { default_type_out: '2' }), undefined);
  assert.equal(creation('/create_report/' + id + '/', { default_type_out: '1' }), undefined);
  assert.equal(resourceList({ kind: 'report_created' }), '/reports_created/');
  journal.confirm(journal.begin('report_created', [], { parent: id }), '2'.repeat(32));
  assert.equal(new RecoveryJournal(directory, scope).read().resources.length, 1);
  assert.ok(cleanupOrder.indexOf('report_created') >= 0);
  assert.ok(cleanupOrder.indexOf('report_created') < cleanupOrder.indexOf('report'));
});

test('Owned map places survive reopening and are removed before their map', t => {
  const directory = fixture(t);
  const journal = new RecoveryJournal(directory, scope);
  const point = '2'.repeat(32);
  const metadata = resourceMetadata('map_point', new URL('http://localhost:8080/save_map_point//'), { map_id: id, name: 'Служебный двор' });
  assert.equal(creation('/save_map_point//', {}), 'map_point');
  assert.equal(resourceList({ kind: 'map_point', ...metadata }), `/edit_map_points/${id}/`);
  journal.confirm(journal.begin('map_point', [], metadata), point);
  assert.deepEqual(new RecoveryJournal(directory, scope).read().resources, [{ kind: 'map_point', id: point, parent: id, name: 'Служебный двор' }]);
  assert.ok(cleanupOrder.indexOf('map_point') >= 0);
  assert.ok(cleanupOrder.indexOf('map_point') < cleanupOrder.indexOf('map'));
  assert.throws(() => journal.confirm(journal.begin('map_point', [point], metadata), point), /existing/i);
});

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'e2e-recovery-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('Confirmed ownership survives reopening; pending creation cannot authorize deletion', t => {
  const directory = fixture(t);
  const journal = new RecoveryJournal(directory, scope);
  const token = journal.begin('device', [], { name: 'Pump' });
  assert.equal(new RecoveryJournal(directory, scope).read().pending.length, 1);
  assert.deepEqual(journal.read().resources, []);
  journal.confirm(token, id, '2'.repeat(32));
  const reopened = new RecoveryJournal(directory, scope);
  assert.deepEqual(reopened.read().resources.map(r => [r.kind, r.id, r.nodeId]), [['device', id, '2'.repeat(32)]]);
  assert.deepEqual(reopened.read().pending, []);
  reopened.forget('device', id);
  assert.deepEqual(journal.read().resources, []);
});

test('An existing or malformed response ID cannot become owned; intent remains pending', t => {
  const journal = new RecoveryJournal(fixture(t), scope);
  const token = journal.begin('mnemonic', [id], {});
  assert.throws(() => journal.confirm(token, id), /existing/i);
  assert.throws(() => journal.confirm(token, '../foreign'), /ID/);
  assert.equal(journal.read().pending.length, 1);
  assert.deepEqual(journal.read().resources, []);
});

test('Scope isolates project, administrator, protocol and server; damaged journal fails closed', t => {
  const directory = fixture(t);
  const journal = new RecoveryJournal(directory, scope);
  journal.confirm(journal.begin('map', [], {}), id);
  for (const other of [{ project: 'other' }, { admin: 'other' }, { baseURL: 'https://localhost:8080' }]) {
    assert.deepEqual(new RecoveryJournal(directory, { ...scope, ...other }).read().resources, []);
  }
  const original = readFileSync(journal.file, 'utf8');
  writeFileSync(journal.file, original.replace(id, 'invalid-id'));
  assert.throws(() => journal.read(), /ID/);
  assert.equal(readFileSync(journal.file, 'utf8'), original.replace(id, 'invalid-id'));
});

test('Only permitted resource metadata can be persisted; numeric child IDs stay scoped to parent', t => {
  const journal = new RecoveryJournal(fixture(t), scope);
  assert.throws(() => journal.begin('user', [], { password: 'secret' }), /metadata/i);
  const token = journal.begin('report_tag', [], { parent: id });
  journal.confirm(token, '12');
  assert.equal(journal.read().resources[0].parent, id);
  assert.throws(() => journal.confirm(journal.begin('map', [], {}), '12'), /ID/);
  journal.cancel(journal.read().pending[0].token);
  assert.equal(journal.read().pending.length, 0);
});

test('Exclusive lock rejects a concurrent run and can be released without deleting resources', t => {
  const directory = fixture(t);
  const journal = new RecoveryJournal(directory, scope);
  const release = journal.lock();
  assert.throws(() => new RecoveryJournal(directory, scope).lock(), /running/i);
  journal.confirm(journal.begin('file_item', [], {}), id);
  release();
  const nextRelease = new RecoveryJournal(directory, scope).lock();
  nextRelease();
  assert.equal(journal.read().resources.length, 1);
});

test('Forgetting one exact resource retains roots and children with colliding numeric IDs', t => {
  const journal = new RecoveryJournal(fixture(t), scope);
  journal.confirm(journal.begin('report_tag', [], { parent: id }), '12');
  journal.confirm(journal.begin('section_trend', [], { parent: '2'.repeat(32) }), '12');
  journal.confirm(journal.begin('trend', [], { parent: '12' }), '13');
  journal.confirm(journal.begin('file_item', [], {}), '3'.repeat(32));
  journal.forget('report_tag', '12');
  assert.equal(journal.read().resources.length, 3);
  journal.forget('section_trend', '12');
  assert.deepEqual(journal.read().resources.map(item => item.kind), ['trend', 'file_item']);
});

test('SCADA tree root slash is not persisted as a parent ID; edits are not creations', () => {
  assert.deepEqual(resourceMetadata('device_group', new URL(scope.baseURL), { title: 'Station', parent_id: '/' }), { name: 'Station' });
  assert.equal(creation('/save_device//', {}), 'device');
  assert.equal(creation(`/save_device/${id}/`, {}), undefined);
  assert.equal(creation('/save_table_tag/', { table_tag_id: '12' }), undefined);
  assert.equal(creation('/save_report_tag/0/', { report_id: id }), 'report_tag');
  assert.equal(creation('/save_report_tag/12/', { report_id: id }), undefined);
});

test('Legacy numeric user IDs can be inventoried but never claimed as newly created', t => {
  const kind = 'user';
  const journal = new RecoveryJournal(fixture(t), scope);
  const token = journal.begin(kind, ['795', '4', '6', '2', id], { name: 'Объект' });
  assert.deepEqual(journal.read().pending[0].before, ['795', '4', '6', '2', id]);
  assert.throws(() => journal.confirm(token, '11'), /Invalid created resource ID/);
  assert.throws(() => journal.confirm(token, id), /existing/i);
  journal.confirm(token, '2'.repeat(32));
  assert.equal(journal.read().resources[0].id, '2'.repeat(32));
  assert.throws(() => journal.begin(kind, ['0'], {}), /Invalid recovery/);
  assert.throws(() => journal.begin(kind, ['invalid'], {}), /Invalid recovery/);
  assert.throws(() => journal.begin('device', ['1'], {}), /Invalid recovery/);
});

test('Numeric projects retain ownership across reopening and reject existing or malformed IDs', t => {
  const directory = fixture(t);
  const journal = new RecoveryJournal(directory, scope);
  const token = journal.begin('project', ['795', '4', '6', '2', id], { name: 'Проект' });
  assert.deepEqual(journal.read().pending[0].before, ['795', '4', '6', '2', id]);
  for (const existing of ['795', id]) assert.throws(() => journal.confirm(token, existing), /existing/i);
  for (const invalid of ['0', '-1', '1.5', '01', '9007199254740992', 'invalid']) {
    assert.throws(() => journal.confirm(token, invalid), /Invalid created resource ID/);
    assert.throws(() => journal.begin('project', [invalid], {}), /Invalid recovery/);
  }
  journal.confirm(token, '796');
  assert.deepEqual(new RecoveryJournal(directory, scope).read().resources, [{ kind: 'project', id: '796', name: 'Проект' }]);
  journal.forget('project', '796');
  assert.deepEqual(journal.read(), { pending: [], resources: [] });
});

test('A new alarm ID cannot claim an existing tree node', t => {
  const journal = new RecoveryJournal(fixture(t), scope);
  const token = journal.begin('alarm', [id], {});
  assert.throws(() => journal.confirm(token, '2'.repeat(32), id), /existing/i);
  assert.deepEqual(journal.read().resources, []);
});

test('Stale lock takeover fails closed while another reclamation claim exists', t => {
  const journal = new RecoveryJournal(fixture(t), scope);
  const dead = Number(spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim());
  const lockFile = `${journal.file}.lock`;
  const old = JSON.stringify({ pid: dead, token: '11111111-1111-4111-8111-111111111111' });
  writeFileSync(lockFile, old);
  writeFileSync(`${lockFile}.reclaim`, JSON.stringify({ pid: process.pid }));
  assert.throws(() => journal.lock());
  assert.equal(readFileSync(lockFile, 'utf8'), old);
  rmSync(`${lockFile}.reclaim`);
  const release = journal.lock();
  release();
});
