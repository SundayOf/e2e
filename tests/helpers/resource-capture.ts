import type { BrowserContext, Route } from '@playwright/test';
import { RecoveryJournal, type RecoveryResource, type ResourceKind } from './recovery-journal';
import { creation, resourceContainer, resourceKeys, resourceList, resourceMetadata, resourceSelector } from './recovery-resources';

export async function resourceRows(context: BrowserContext, origin: string, resource: Pick<RecoveryResource, 'kind'> & Partial<RecoveryResource>): Promise<{ id: string; children: string[]; system: boolean; places?: number }[]> {
  const url = new URL(resourceList(resource), origin);
  if (resource.projectId && resource.kind !== 'project') url.searchParams.set('project_id', resource.projectId);
  const response = await context.request.get(url.href, { maxRedirects: 0 });
  if ([403, 404].includes(response.status()) && resource.projectId && resource.kind !== 'project') {
    const projects = await resourceRows(context, origin, { kind: 'project' });
    if (!projects.some(project => project.id === resource.projectId)) return [];
  }
  if ([403, 404].includes(response.status()) && resource.parent) {
    const parents: Partial<Record<ResourceKind, ResourceKind>> = { tag: 'device', map_object: 'map', map_point: 'map',
      report_tag: 'report', table_tag: 'table_tags', section_trend: 'main_trend', trend: 'main_trend' };
    const kind = parents[resource.kind];
    if (kind) {
      const parents = await resourceRows(context, origin, { kind, projectId: resource.projectId });
      const parentId = resource.kind === 'trend' ? resource.objectId : resource.parent;
      if (!parents.some(parent => parent.id === parentId)) return [];
    }
  }
  if (!response.ok()) throw new Error(`Cannot read recovery list ${url.pathname}: ${response.status()}`);
  const html = await response.text();
  const page = context.pages().find(page => !page.isClosed());
  if (!page) throw new Error('Recovery requires an open page');
  return page.evaluate(({ html, selector, kind, container }) => {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    if (doc.querySelector('input[type="password"]')) throw new Error('Recovery list returned a login form');
    if (!doc.querySelector(container)) {
      throw new Error('Recovery list has an unexpected format');
    }
    return [...doc.querySelectorAll(selector)].flatMap(node => {
      const id = node.getAttribute('rec_id') || node.getAttribute('node_id') || node.getAttribute('item_id') || node.id.replace('table_section_id_', '');
      if (!id) return [];
      const tree = doc.getElementById(`children_${id}`) || node.closest('[id^="tree_"]');
      const children = tree ? [...tree.querySelectorAll('[node_id], [item_id]')].map(child => child.getAttribute('node_id') || child.getAttribute('item_id')!).filter(child => child !== id) : [];
      const system = kind === 'tag' && node.matches('tr[rec_id]') && !!node.querySelector('td.status_device');
      const places = kind === 'map' ? node.querySelector('td.tag2[onclick*="os.maps.points.list"]') : null;
      return [{ id, children, system, ...(places ? { places: Number(places.textContent?.trim()) } : {}) }];
    });
  }, { html, selector: resourceSelector(resource), kind: resource.kind, container: resourceContainer(resource.kind) });
}

export async function captureResources(context: BrowserContext, origin: string, journal: RecoveryJournal, kinds: readonly ResourceKind[]) {
  let failure: unknown;
  const handler = async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== new URL(origin).origin) return route.fallback();
    if (url.pathname.startsWith('/delete_')) {
      const affected = journal.read().resources.filter(item => kinds.includes(item.kind) &&
        (url.pathname === `/delete_${item.kind}/` ||
          item.kind === 'report_created' && url.pathname === '/delete_reports_created/' ||
          item.kind === 'template' && url.pathname === `/delete_template/${item.id}/` ||
          ['map_object', 'map_point'].includes(item.kind) && url.pathname === `/delete_${item.kind}/${item.parent}/` ||
          ['device', 'device_group', 'alarm'].includes(item.kind) && url.pathname === '/delete_device/'));
      if (!affected.length) return route.fallback();
      try {
        const response = await route.fetch({ maxRedirects: 0 });
        if (response.ok()) {
          const data = await response.json();
          if (!data.error && Array.isArray(data.ids)) {
            const ids = data.ids.map(String);
            const removed = journal.read().resources.filter(item => ids.includes(item.id) || item.nodeId && ids.includes(item.nodeId));
            for (const item of removed) {
              const rows = await resourceRows(context, origin, item);
              if (!rows.some(row => row.id === item.id || row.id === item.nodeId)) forgetResource(journal, item);
            }
          }
        }
        return route.fulfill({ response });
      } catch (error) {
        failure = error;
        return route.abort('failed').catch(() => {});
      }
    }
    if (request.method() !== 'POST' || !url.pathname.startsWith('/save_')) return route.fallback();
    let body: Record<string, unknown>;
    try { body = JSON.parse(request.postData() || '{}'); }
    catch { return route.fallback(); }
    const kind = creation(url.pathname, body);
    if (!kind || !kinds.includes(kind)) return route.fallback();
    try {
      const details = resourceMetadata(kind, url, body);
      if ((kind === 'trend' || kind === 'mark_tag') && !details.objectId) {
        const trends = journal.read().resources.filter(item => item.kind === 'main_trend');
        if (kind === 'trend') details.objectId = journal.read().resources.find(item => item.kind === 'section_trend' && item.id === details.parent)?.parent;
        else if (trends.length === 1) details.objectId = trends[0].id;
        if (!details.objectId) throw new Error(`Cannot identify parent trend for ${kind}`);
      }
      const before = (await resourceRows(context, origin, { kind, ...details })).map(row => row.id);
      const token = journal.begin(kind, before, details);
      const response = await route.fetch({ maxRedirects: 0 });
      const data = await response.json();
      if (response.ok() && !data.error) {
        if (kind === 'project' && !['string', 'number'].includes(typeof data[resourceKeys[kind]])) throw new Error('Invalid project response ID');
        journal.confirm(token, String(data[resourceKeys[kind]]), data.node_id || undefined);
      } else if (data.error) journal.cancel(token);
      else throw new Error(`Unconfirmed creation: ${kind}`);
      await route.fulfill({ response });
    } catch (error) {
      failure = error;
      await route.abort('failed').catch(() => {});
    }
  };
  await context.route(/\/(?:save|delete)_[a-z_]+\//, handler);
  return async () => {
    await context.unrouteAll({ behavior: 'wait' });
    if (failure) throw failure;
  };
}

export function forgetResource(journal: RecoveryJournal, resource: RecoveryResource) {
  journal.forget(resource.kind, resource.id);
}
