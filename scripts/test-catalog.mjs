import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const sections = {
  access: 'Вход и сеанс', users: 'Пользователи', groups: 'Группы', projects: 'Проекты',
  devices: 'Устройства', drivers: 'Драйверы', tags: 'Теги', formulas: 'Формулы',
  alarms: 'Аварии', triggers: 'Триггеры', 'tag-tables': 'Таблицы тегов',
  mnemonics: 'Мнемосхемы', menu: 'Меню', trends: 'Тренды', layouts: 'Компоновщики',
  maps: 'Карты', cameras: 'Камеры', files: 'Файлы', reports: 'Отчёты', planners: 'Планировщики',
  settings: 'Настройки', backup: 'Резервные копии', guide: 'Справка', connection: 'Связь',
};
export const purposes = {
  functional: 'Функциональные проверки', permissions: 'Проверки прав доступа',
  validation: 'Проверки ввода данных', recovery: 'Восстановление после сбоев',
};
export const permissions = {
  administrator: 'Администратор', 'project.access': 'Доступ к проекту',
  'configuration.access': 'Панель конфигурации',
  'projects.edit': 'Проекты', 'devices.edit': 'Устройства/Камеры',
  'tag.write': 'Запись значения тега',
  'trends.edit': 'Тренды', 'mnemonics.edit': 'Мнемосхемы',
  'menu.edit': 'Меню',
  'alarms.edit': 'Аварии', 'alarm.acknowledge': 'Подтверждение аварии',
  'layouts.edit': 'Компоновщики', 'maps.edit': 'Карты',
  'files.edit': 'Файловый менеджер', 'file.read': 'Чтение файла', 'file.write': 'Запись файла',
  'reports.edit': 'Отчёты', 'planners.edit': 'Планировщики',
  'profile.edit': 'Свой профиль', 'rights.edit': 'Пользователи и группы',
};

function fingerprint(root) {
  const files = [];
  function walk(directory) {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && /\.(?:ts|js|mjs|json)$/.test(entry.name)) files.push(path);
    }
  }
  walk(join(root, 'tests'));
  for (const name of readdirSync(root)) {
    if (/^playwright.*\.config\.(?:ts|js|mjs)$/.test(name) || ['.env', 'tsconfig.json', 'package.json', 'package-lock.json'].includes(name)) files.push(join(root, name));
  }
  for (const name of ['@playwright/test', 'playwright', 'typescript']) {
    const file = join(root, 'node_modules', name, 'package.json');
    if (existsSync(file)) files.push(file);
  }
  const hash = createHash('sha256');
  for (const path of files.sort()) hash.update(path).update('\0').update(readFileSync(path)).update('\0');
  return hash.digest('hex');
}

function validate(metadata) {
  if (metadata?.schemaVersion !== 1 || !Array.isArray(metadata.cases)) throw new Error('Неизвестная версия описаний кейсов.');
  const ids = new Set();
  for (const item of metadata.cases) {
    if (typeof item.id !== 'string' || !/^[a-z][a-z\d.-]{2,79}$/.test(item.id) || ids.has(item.id)) throw new Error(`Неверный или повторяющийся ID кейса: ${item.id}`);
    ids.add(item.id);
    if (!Object.hasOwn(sections, item.section) || !Array.isArray(item.purposes) || !item.purposes.length
      || item.purposes.some(key => !Object.hasOwn(purposes, key))) throw new Error(`Неверные признаки кейса ${item.id}`);
    if (typeof item.description !== 'string' || !item.description.trim() || typeof item.cleanup !== 'string'
      || typeof item.changesAccess !== 'boolean') throw new Error(`Неполное описание кейса ${item.id}`);
    if (!Array.isArray(item.conditions) || !item.conditions.length
      || item.conditions.some(row => !row || typeof row.condition !== 'string' || !row.condition.trim()
        || typeof row.expected !== 'string' || !row.expected.trim())
      || typeof item.preparation !== 'string' || !item.preparation.trim()) {
      throw new Error(`Неполные условия кейса ${item.id}`);
    }
    for (const role of ['user', 'admin']) {
      const access = item.access?.[role];
      if (!access || !Array.isArray(access.requires) || !Array.isArray(access.forbids)
        || [...access.requires, ...access.forbids].some(key => !Object.hasOwn(permissions, key))
        || access.requires.some(key => access.forbids.includes(key)) || !Array.isArray(access.adminStages)
        || access.adminStages.some(stage => !['setup', 'action', 'cleanup'].includes(stage))
        || (access.unverified !== undefined && (!Array.isArray(access.unverified) || access.unverified.some(text => typeof text !== 'string')))) throw new Error(`Неверные требования к правам: ${item.id}, ${role}`);
    }
  }
  return metadata.cases;
}

export function createCatalog({ projectRoot, discover }) {
  const discovery = new Map();
  const snapshots = new Map();
  let metadata;
  let metadataHash;

  async function get(role = 'user') {
    if (!['user', 'admin'].includes(role)) throw new Error('Неверная роль.');
    const sourceHash = fingerprint(projectRoot);
    const contents = readFileSync(join(projectRoot, 'docs', 'cases.json'));
    const nextHash = createHash('sha256').update(contents).digest('hex');
    if (metadataHash !== nextHash) {
      metadata = validate(JSON.parse(contents.toString('utf8')));
      metadataHash = nextHash;
    }
    const existing = snapshots.get(role);
    if (existing?.sourceHash === sourceHash && existing.metadataHash === metadataHash) return existing.value;
    let cached = discovery.get(role);
    if (cached?.sourceHash !== sourceHash) {
      cached = { sourceHash, promise: Promise.resolve().then(() => discover(role, sourceHash)) };
      discovery.set(role, cached);
      cached.promise.catch(() => { if (discovery.get(role) === cached) discovery.delete(role); });
    }
    const records = metadata;
    const recordsHash = metadataHash;
    const found = await cached.promise;
    if (fingerprint(projectRoot) !== sourceHash) throw new Error('Файлы тестов изменились при обновлении каталога. Повторите запрос.');
    const ready = snapshots.get(role);
    if (ready?.sourceHash === sourceHash && ready.metadataHash === recordsHash) return ready.value;
    const descriptions = new Map(records.map(item => [item.id, item]));
    const ids = new Set();
    const cases = found.map(test => {
      const detail = descriptions.get(test.id);
      if (!detail || ids.has(test.id)) throw new Error(`Для теста нужен уникальный case ID и описание: ${test.id || test.title}`);
      ids.add(test.id);
      const effectiveRole = test.project === 'permissions' ? 'user' : role;
      return { ...test, ...detail, title: test.title, file: test.file, role: effectiveRole, access: detail.access[effectiveRole],
        requirements: { permissions: detail.access.user.requires, adminStages: detail.access.user.adminStages } };
    });
    if (cases.length !== records.length) throw new Error('Описания и найденные тесты расходятся. Проверьте case ID.');
    const value = { version: randomUUID(), role, sections, purposes, permissions, cases };
    snapshots.set(role, { sourceHash, metadataHash: recordsHash, value });
    return value;
  }
  return { get };
}
