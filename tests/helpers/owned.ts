import { expect, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { validId } from './recovery-journal';

const created = new WeakMap<BrowserContext, Set<string>>();

function validOwnedId(id: unknown, kind?: 'project') {
  return kind === 'project' ? validId(kind, id) : typeof id === 'string' && /^[a-f\d]{32}$/i.test(id);
}

function ownershipKey(id: string, kind?: 'project') {
  return kind === 'project' && !/^[a-f\d]{32}$/i.test(id) ? `project:${id}` : id;
}

export function rememberCreated(page: Page, id: unknown, kind?: 'project'): string {
  expect(validOwnedId(id, kind), 'Сервер вернул ID созданного объекта').toBe(true);
  const ids = created.get(page.context()) ?? new Set<string>();
  ids.add(ownershipKey(id as string, kind));
  created.set(page.context(), ids);
  return id as string;
}

export async function saveOwned(page: Page, path: string, key: string | [string, ...string[]], submit: () => Promise<unknown>) {
  const initial = await page.locator('[rec_id], [node_id], [item_id]').evaluateAll(nodes =>
    nodes.flatMap(node => ['rec_id', 'node_id', 'item_id'].map(name => node.getAttribute(name))).filter(Boolean));
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname.startsWith(path)),
    submit(),
  ]);
  expect(response.ok()).toBe(true);
  const result = await response.json();
  expect(result.error).toBeFalsy();
  const kind = (path === '/save_project/' || path === '/save_project//') && key === 'project_id' ? 'project' : undefined;
  const ids = (typeof key === 'string' ? [key] : key).map(field => kind && typeof result[field] === 'number' ? String(result[field]) : result[field]);
  for (const id of ids) {
    expect(validOwnedId(id, kind), 'Сервер вернул ID созданного объекта').toBe(true);
    expect(initial, 'Создание не должно возвращать ID существующего объекта').not.toContain(id);
  }
  return ids.map(id => rememberCreated(page, id, kind))[0];
}

export async function requireOwned(page: Page, row: Locator, attribute = 'rec_id', kind?: 'project') {
  const id = await row.getAttribute(attribute);
  expect(id && created.get(page.context())?.has(ownershipKey(id, kind)), 'Изменять и удалять можно только созданный этим тестом объект').toBe(true);
}
