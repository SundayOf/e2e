import { expect, type Browser, type BrowserContext } from '@playwright/test';
import { resolve } from 'node:path';
import { bootstrapData } from './bootstrap-data';
import { RecoveryJournal, type RecoveryResource } from './recovery-journal';
import { cleanupOrder } from './recovery-resources';
import { forgetResource, resourceRows } from './resource-capture';
import { openProject, signInAsAdmin } from './scada';

export function newRecoveryJournal() {
  return new RecoveryJournal(resolve('reports/state/resources'), {
    baseURL: bootstrapData.baseURL, project: bootstrapData.project, admin: bootstrapData.admin.login,
  });
}

async function children(context: BrowserContext, resource: RecoveryResource) {
  const childKinds = {
    device: 'tag', map: 'map_object', report: 'report_tag', main_trend: 'section_trend',
    table_tags: 'table_tag', section_trend: 'trend',
  } as const;
  const kind = childKinds[resource.kind as keyof typeof childKinds];
  if (!kind) return [];
  const rows = await resourceRows(context, bootstrapData.baseURL, {
    kind, parent: resource.id, objectId: resource.kind === 'section_trend' ? resource.parent : resource.id,
    projectId: resource.projectId,
  });
  return resource.kind === 'device' ? rows.filter(row => !row.system) : rows;
}

async function remove(context: BrowserContext, resource: RecoveryResource) {
  let path = `/delete_${resource.kind}/`;
  let method = 'POST';
  const id = resource.id;
  let body: Record<string, unknown> = { ids: [id] };
  if (['device', 'device_group', 'alarm'].includes(resource.kind)) {
    path = '/delete_device/';
    body = { ids: [resource.nodeId || id], delete_devices: Number(resource.kind === 'device'),
      delete_alarms: Number(resource.kind === 'alarm'), delete_mnemonics: 0, delete_alarms_tags: 0,
      delete_trends: 0, delete_reports: 0, delete_table_tags: 0, delete_planners: 0,
      delete_triggers: 0, delete_triggers_tags: 0, delete_linkers: 0, delete_cameras: 0 };
  }
  if (resource.kind === 'tag') body = { ids: [id], device_id: resource.parent, delete_alarms_tags: 0, delete_links_tags: 0 };
  if (resource.kind === 'map_object' || resource.kind === 'map_point') path += `${resource.parent}/`;
  if (['report_tag', 'section_trend', 'trend', 'template'].includes(resource.kind)) { path += `${id}/`; method = 'GET'; }
  if (resource.kind === 'report_created') path = '/delete_reports_created/';
  const url = new URL(path, bootstrapData.baseURL);
  if (resource.projectId && resource.kind !== 'project') url.searchParams.set('project_id', resource.projectId);
  if (resource.kind === 'table_tag') url.searchParams.set('table_id', resource.parent!);
  if (resource.kind === 'mark_tag') {
    url.searchParams.set('open_object_type', 'open_main_trend');
    url.searchParams.set('open_object_id', resource.objectId!);
  }
  const response = await context.request.fetch(url.href, {
    method, ...(method === 'POST' ? { data: JSON.stringify(body), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } } : {}),
    maxRedirects: 0,
  });
  expect(response.ok(), `Очистка своего объекта: ${resource.kind}`).toBe(true);
  expect((await response.json()).error, `Сервер отклонил очистку: ${resource.kind}`).toBeFalsy();
}

export async function recoverResources(browser: Browser, journal: RecoveryJournal) {
  const state = journal.read();
  if (!state.resources.length && !state.pending.length) return;
  if (state.pending.length) throw new Error('Создание было прервано до подтверждения ID. Автоматическое удаление по имени запрещено; сохранён журнал очистки.');
  const context = await browser.newContext({ baseURL: bootstrapData.baseURL, ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    await signInAsAdmin(page);
    await openProject(page, bootstrapData.project);
    const groupDepth = new Map<string, number>();
    for (const projectId of new Set(state.resources.filter(item => item.kind === 'device_group').map(item => item.projectId))) {
      const groups = await resourceRows(context, bootstrapData.baseURL, { kind: 'device_group', projectId });
      for (const group of groups) groupDepth.set(group.id, groups.filter(parent => parent.children.includes(group.id)).length);
    }
    const depth = (resource: RecoveryResource, seen = new Set<RecoveryResource>()): number => {
      if (resource.kind === 'device_group') return groupDepth.get(resource.id) ?? 0;
      if (seen.has(resource)) throw new Error('Cycle in recovery resource parents');
      seen.add(resource);
      const parent = resource.parent && state.resources.find(item => item.kind === resource.kind && item.id === resource.parent && item.projectId === resource.projectId);
      return parent ? 1 + depth(parent, seen) : 0;
    };
    const ordered = state.resources.slice().reverse().sort((a, b) =>
      cleanupOrder.indexOf(a.kind) - cleanupOrder.indexOf(b.kind) || depth(b) - depth(a));
    for (const resource of ordered) {
      if (!journal.read().resources.some(item => item.kind === resource.kind && item.id === resource.id)) continue;
      const rows = await resourceRows(context, bootstrapData.baseURL, resource);
      const row = rows.find(row => row.id === resource.id || row.id === resource.nodeId);
      if (!row) { forgetResource(journal, resource); continue; }
      if (resource.kind === 'map') expect(row.places, 'Проверяем отсутствие мест перед удалением карты').toBe(0);
      expect(row.children, 'Не удаляем объект с оставшимися дочерними узлами').toEqual([]);
      expect(await children(context, resource), 'Не удаляем объект с оставшимися дочерними записями').toEqual([]);
      if (resource.kind === 'project') {
        const ownTree = await resourceRows(context, bootstrapData.baseURL, { kind: 'device', projectId: resource.id });
        expect(ownTree, 'Не удаляем непустой временный проект').toEqual([]);
      }
      await remove(context, resource);
      let after = rows;
      await expect.poll(async () => {
        after = await resourceRows(context, bootstrapData.baseURL, resource);
        return after.some(row => row.id === resource.id || row.id === resource.nodeId);
      }, { timeout: 5000, message: `Удалён свой объект ${resource.kind}: ${resource.id}` }).toBe(false);
      const foreignIds = rows.filter(row => row.id !== resource.id && row.id !== resource.nodeId).map(row => row.id);
      expect(after.map(row => row.id), 'Остальные записи списка сохранены').toEqual(expect.arrayContaining(foreignIds));
      forgetResource(journal, resource);
    }
  } finally { await context.close(); }
}
