import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
function listed(...args) {
  const result = spawnSync(process.execPath, [cli, 'test', ...args, '--list', '--reporter=json'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.errors, []);
  const records = [];
  const collect = suites => {
    for (const suite of suites || []) {
      for (const spec of suite.specs || []) for (const item of spec.tests) records.push({ title: spec.title, project: item.projectName });
      collect(suite.suites);
    }
  };
  collect(report.suites);
  return records;
}

test('Обычный запуск проверки окружения не выбирает подготовку', () => {
  assert.deepEqual(listed('--config', 'scripts/environment-check.config.ts'), [{
    title: 'Подготовленные данные и права позволяют запуск тестов', project: 'environment-check',
  }]);
});

test('Подготовка выбирается только отдельным проектом', () => {
  assert.deepEqual(listed('--config', 'scripts/environment-check.config.ts', '--project', 'environment-prepare'), [{
    title: 'Подготовить пользователя, группу, проект и права', project: 'environment-prepare',
  }]);
});

test('Пересоздание выбирается только отдельной командой', () => {
  assert.deepEqual(listed('--config', 'scripts/environment-check.config.ts', '--project', 'environment-reset'), [{
    title: 'Пересоздать подготовку и удалить зарезервированные данные', project: 'environment-reset',
  }]);
});

test('Проверка и подготовка отсутствуют в обычном каталоге UI', () => {
  const records = listed('--config', 'playwright.ui.config.ts', '--project', 'user');
  assert.ok(records.some(item => item.title === 'Просмотр пользователей онлайн'));
  assert.ok(records.every(item => !item.title.includes('состояние подготовки') && !item.title.includes('Подготовленные данные') && item.title !== 'Подготовить пользователя, группу, проект и права'));
});

test('Ручная команда подготовки заменяет отдельное сохранение эталона', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(Object.hasOwn(scripts, 'environment:capture'), false);
  assert.match(scripts['environment:prepare'], /--config scripts\/environment-check\.config\.ts\b/);
  assert.match(scripts['environment:prepare'], /--project environment-prepare\b/);
  assert.match(scripts['environment:prepare'], /--headed\b/);
  assert.match(scripts['environment:prepare'], /--workers=1\b/);
});

test('Просмотр списка подготовки не создаёт эталон или журналы', t => {
  const directory = mkdtempSync(join(tmpdir(), 'prepared-list-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = fileURLToPath(new URL('./environment-check.config.ts', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'test', '--config', config, '--project', 'environment-prepare', '--list', '--reporter=json'], {
    cwd: directory, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.errors, []);
  assert.equal(existsSync(join(directory, 'reports')), false);
});
