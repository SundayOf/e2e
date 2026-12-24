import { rememberCreated, requireOwned, saveOwned } from './helpers/owned';
import type { Page, Request, TestInfo } from '@playwright/test';
import { expect, test } from './helpers/test';
import {
  closeMessage, chooseTag, deleteVirtualDevice, ensureProject, ensureVirtualDevice, ensureVirtualTag,
  openDeviceTags, openDeviceTree, openProject, projectName, setTagValue, signIn,
} from './helpers/scada';
import { deleteViewRow, openViewList, viewRow } from './helpers/view';
import { deleteMnemonic, ensureMnemonic, openMnemonicEditor, saveMnemonicEditor } from './helpers/mnemonic';
import { setObjectAccess } from './helpers/access';
import { deleteMenuLink, ensureMenuLink } from './helpers/menu';
import { setPermissionRights } from './helpers/permissions';
import { signInAsAdmin, signOut } from './helpers/scada';

type Location = { lat: number; lon: number; zoom: number };
type Feature = { get(key: string): unknown; getGeometry(): { getCoordinates(): number[] } };
type MapWindow = Window & { os?: { maps?: { init?: { data?: { pointer?: { map?: {
  getTargetElement(): HTMLElement;
  getViewport(): HTMLElement;
  getSize(): number[];
  getView(): { getCenter(): number[]; getZoom(): number; getResolution(): number; getProjection(): { getCode(): string } };
  getPixelFromCoordinate(coordinate: number[]): number[];
  forEachFeatureAtPixel(pixel: number[], callback: (feature: Feature) => Feature | undefined): Feature | undefined;
  getLayers(): { getArray(): { getSource(): { getFeatures?: () => Feature[] } }[] };
} } } } } } };
type OwnMap = { name: string; id: string; markerId: string; markerName: string; knownIds: Set<string> };
type Cleanup = (action: () => Promise<void>) => void;
const tileRequests = new WeakMap<Page, Set<string>>();

test.use({ actionTimeout: 10_000, recoveryKinds: ['device', 'tag', 'map', 'map_object'] });
test.beforeEach(async ({ page }) => {
  tileRequests.set(page, new Set());
  await page.route(url => /(^|\.)tile\.openstreetmap\.org$/.test(url.hostname) && /^\/\d+\/\d+\/\d+\.png$/.test(url.pathname), async route => {
    const [z, x, y] = new URL(route.request().url()).pathname.match(/\d+/g)!.map(Number);
    tileRequests.get(page)!.add(`${z}/${x}/${y}`);
    const color = tileColor(z, x, y);
    await route.fulfill({ contentType: 'image/svg+xml', headers: { 'Access-Control-Allow-Origin': '*' },
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="rgb(${color.slice(0, 3).join(',')})"/></svg>` });
  });
  await signIn(page);
  await ensureProject(page, projectName);
  await openProject(page, projectName);
});

const tileColor = (z: number, x: number, y: number) => [40 + x % 180, 40 + y % 180, 40 + z * 10, 255];
const project = ({ lat, lon }: Pick<Location, 'lat' | 'lon'>) => [
  6378137 * lon * Math.PI / 180,
  6378137 * Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)),
];
const claimId = (value: unknown, known: Set<string>) => {
  if (typeof value !== 'string' || !/^[a-f\d]{32}$/i.test(value)) throw new Error('Сервер не вернул ID созданного объекта');
  expect(known.has(value), 'Существующий объект не становится собственным').toBe(false);
  known.add(value);
  return value;
};

async function openObjects(page: Page, map: OwnMap) {
  await openViewList(page, 'Карты');
  const row = page.locator(`#table_option tr[rec_id="${map.id}"]`);
  await expect(row.getByRole('cell', { name: map.name, exact: true })).toBeVisible();
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/edit_map_objects/${map.id}/` && r.ok(), { timeout: 10_000 });
  await row.locator('td.tag2[onclick*="os.maps.objects.list"]').click();
  await (await loaded).finished();
  await expect(page.locator('#header_main > div:first-child')).toContainText(`Объекты для карты «${map.name}»`);
}

async function removeMarker(page: Page, map: OwnMap) {
  if (!map.markerId) return;
  await openObjects(page, map);
  const row = page.locator(`#table_option tr[rec_id="${map.markerId}"]`);
  if (await row.count()) {
    const [deleted] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === `/delete_map_object/${map.id}/` && r.request().method() === 'POST', { timeout: 10_000 }),
      deleteViewRow(page, row, 'Удалить объект(ы)?'),
    ]);
    expect(deleted.ok()).toBe(true);
    expect((await deleted.json()).error).toBeFalsy();
  }
  await openObjects(page, map);
  await expect(page.locator(`#table_option tr[rec_id="${map.markerId}"]`)).toHaveCount(0);
  map.markerId = '';
}

async function createMap(page: Page, onCleanup: Cleanup, info: TestInfo, name: string, location: Location) {
  await openViewList(page, 'Карты');
  await expect(viewRow(page, name), 'Занятую карту не изменяем').toHaveCount(0);
  const ids = await page.locator('#table_option tr[rec_id]').evaluateAll(rows => rows.map(row => row.getAttribute('rec_id')!));
  const map: OwnMap = { name, id: '', markerId: '', markerName: '', knownIds: new Set(ids) };
  onCleanup(async () => {
    if (info.status !== info.expectedStatus) await page.screenshot({ path: info.outputPath('Карта перед очисткой.png'), timeout: 3000 }).catch(() => {});
    await closeMessage(page);
    if (await page.locator('#my_confirm').isVisible()) await page.locator('#btn_cancel_confirm').click();
    for (const id of ['form_edit_map_objects', 'form_edit_map']) {
      const form = page.locator(`#${id}`);
      if (await form.isVisible()) await form.locator('#form_cancel').click();
    }
    if (!map.id) return;
    await removeMarker(page, map);
    await openObjects(page, map);
    await expect(page.locator('#table_option tr[rec_id]'), 'Чужие зависимые объекты не удаляем каскадом').toHaveCount(0);
    await openViewList(page, 'Карты');
    const row = page.locator(`#table_option tr[rec_id="${map.id}"]`);
    await expect(row.locator('td.tag2[onclick*="os.maps.points.list"]'), 'Карта с чужими местами не удаляется').toHaveText('0');
    const [deleted] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/delete_map/' && r.request().method() === 'POST', { timeout: 10_000 }),
      deleteViewRow(page, row, 'Удалить карту(ы)?'),
    ]);
    expect(deleted.ok()).toBe(true);
    expect((await deleted.json()).error).toBeFalsy();
    await openViewList(page, 'Карты');
    await expect(page.locator(`#table_option tr[rec_id="${map.id}"]`)).toHaveCount(0);
    map.id = '';
  });
  await page.locator('#header_main .btn_add[onclick="os.maps.edit(\'-\')"]').click();
  const form = page.locator('#form_edit_map');
  await form.locator('#name').fill(name);
  for (const key of ['lat', 'lon'] as const) await form.locator(`#${key}`).fill(String(location[key]));
  await form.locator('#scale').fill(String(location.zoom));
  const created = page.waitForResponse(r => new URL(r.url()).pathname === '/save_map//' && r.request().method() === 'POST', { timeout: 10_000 });
  await form.locator('#form_ok').click();
  const response = await created;
  const result = await response.json();
  map.id = claimId(result.map_id, map.knownIds);
  expect(response.ok()).toBe(true);
  expect(result.error).toBeFalsy();
  rememberCreated(page, map.id);
  await expect(viewRow(page, name)).toHaveAttribute('rec_id', map.id);
  return map;
}

async function openMap(page: Page, map: OwnMap) {
  await openViewList(page, 'Карты');
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/init_map/${map.id}/` && r.ok(), { timeout: 10_000 });
  await page.locator(`#table_option tr[rec_id="${map.id}"] td.map_`).click();
  await (await loaded).finished();
  await expect(page.locator('#main .ol-viewport')).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const map = (window as MapWindow).os?.maps?.init?.data?.pointer?.map;
    return !!map && map.getTargetElement() === document.querySelector('#main') && map.getTargetElement().isConnected;
  })).toBe(true);
}

async function editMap(page: Page, map: OwnMap) {
  await openViewList(page, 'Карты');
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/edit_map/${map.id}/` && r.ok(), { timeout: 10_000 });
  await page.locator(`#table_option tr[rec_id="${map.id}"] td.edit`).click();
  await (await loaded).finished();
  const form = page.locator('#form_edit_map');
  await expect(form).toBeVisible();
  return form;
}

async function checkView(page: Page, location: Location) {
  const expected = project(location);
  const resolution = 2 * Math.PI * 6378137 / (256 * 2 ** location.zoom);
  await expect.poll(() => page.evaluate(({ expected, resolution, zoom }) => {
    const view = (window as MapWindow).os!.maps!.init!.data!.pointer!.map!.getView();
    const center = view.getCenter();
    return view.getProjection().getCode() === 'EPSG:3857' && Math.abs(view.getZoom() - zoom) < 0.001
      && Math.abs(view.getResolution() - resolution) < 0.001
      && center.every((value, i) => Math.abs(value - expected[i]) <= resolution);
  }, { expected, resolution, zoom: location.zoom })).toBe(true);
}

// Читаем настоящую отрисовку canvas; состояние и рендереры движка не вызываются для изменения карты.
async function pixels(page: Page, coordinate?: number[]) {
  return page.evaluate(coordinate => {
    const map = (window as MapWindow).os!.maps!.init!.data!.pointer!.map!;
    const pixel = coordinate ? map.getPixelFromCoordinate(coordinate) : map.getSize().map(value => value / 2);
    if (coordinate) pixel[1] -= 10;
    const viewport = document.querySelector('#main .ol-viewport')!.getBoundingClientRect();
    return Array.from(document.querySelectorAll<HTMLCanvasElement>('#main .ol-layer canvas')).flatMap(canvas => {
      const box = canvas.getBoundingClientRect();
      if (!box.width || !box.height) return [];
      const x = Math.floor((viewport.x + pixel[0] - box.x) * canvas.width / box.width);
      const y = Math.floor((viewport.y + pixel[1] - box.y) * canvas.height / box.height);
      if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return [];
      return [Array.from(canvas.getContext('2d')!.getImageData(x, y, 1, 1).data)];
    });
  }, coordinate);
}

async function markerHit(page: Page, id: string, coordinate: number[]) {
  return page.evaluate(({ id, coordinate }) => {
    const map = (window as MapWindow).os!.maps!.init!.data!.pointer!.map!;
    const pixel = map.getPixelFromCoordinate(coordinate);
    pixel[1] -= 10;
    const hit = map.forEachFeatureAtPixel(pixel, feature => feature.get('id') === id ? feature : undefined);
    return hit?.getGeometry().getCoordinates() || null;
  }, { id, coordinate });
}

async function openTree(page: Page) {
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/edit_devices/' && r.ok(), { timeout: 10_000 });
  await openDeviceTree(page);
  await (await loaded).finished();
}

async function createMapDevice(page: Page, onCleanup: Cleanup, name: string) {
  let deviceId = '';
  const device = page.locator('#panel_main2 #main .devices_tree_title').filter({ hasText: new RegExp(`^${name}$`) });
  await openTree(page);
  await expect(device, 'Занятое устройство не изменяем').toHaveCount(0);
  const deviceIds = new Set(await page.locator('#panel_main2 #main .devices_tree_title[node_id]').evaluateAll(rows => rows.map(row => row.getAttribute('node_id')!)));
  onCleanup(async () => {
    for (const id of ['form_edit2', 'form_edit_tag', 'form_edit_device_hub']) {
      const form = page.locator(`#${id}`);
      if (await form.isVisible()) await form.locator('.header > .close_form').click();
    }
    if (!deviceId) return;
    await openTree(page);
    if (await device.count()) {
      await expect(device).toHaveAttribute('node_id', deviceId);
      const [deleted] = await Promise.all([
        page.waitForResponse(r => new URL(r.url()).pathname === '/delete_device/' && r.request().method() === 'POST', { timeout: 10_000 }),
        deleteVirtualDevice(page, name),
      ]);
      expect(deleted.ok()).toBe(true);
      expect((await deleted.json()).error).toBeFalsy();
      await deleted.finished();
    }
    await openTree(page);
    await expect(page.locator(`.devices_tree_title[node_id="${deviceId}"]`)).toHaveCount(0);
    await expect(device).toHaveCount(0);
  });
  const created = page.waitForResponse(r => new URL(r.url()).pathname === '/save_device//' && r.request().method() === 'POST', { timeout: 10_000 });
  const row = await ensureVirtualDevice(page, name);
  const response = await created;
  const result = await response.json();
  deviceId = claimId(result.node_id, deviceIds);
  expect(response.ok()).toBe(true);
  expect(result.error).toBeFalsy();
  rememberCreated(page, deviceId);
  await expect(row).toHaveAttribute('node_id', deviceId);
}

test('Центр и масштаб рабочей карты', { tag: ['@map', '@map03', '@base', '@case-0028'] }, async ({ page, onCleanup }, info) => {
  test.setTimeout(60_000);
  const initial = { lat: 55.75, lon: 37.62, zoom: 12 };
  const changed = { lat: 59.94, lon: 30.32, zoom: 10 };
  const map = await createMap(page, onCleanup, info, 'Карта', initial);
  for (const [index, location] of [initial, changed].entries()) {
    await test.step(index ? 'Сохранить новый центр и масштаб' : 'Проверить исходный центр и масштаб', async () => {
      const form = await editMap(page, map);
      if (index) {
        for (const key of ['lat', 'lon'] as const) await form.locator(`#${key}`).fill(String(location[key]));
        await form.locator('#scale').fill(String(location.zoom));
        const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_map/${map.id}/` && r.request().method() === 'POST', { timeout: 10_000 });
        await form.locator('#form_ok').click();
        expect((await (await saved).json()).error).toBeFalsy();
        await editMap(page, map);
      }
      await expect(form.locator('#lat')).toHaveValue(String(location.lat));
      await expect(form.locator('#lon')).toHaveValue(String(location.lon));
      await expect(form.locator('#scale')).toHaveValue(String(location.zoom));
      await form.locator('#form_cancel').click();
      await openMap(page, map);
      await checkView(page, location);
      const n = 2 ** location.zoom;
      const x = Math.floor((location.lon + 180) / 360 * n);
      const lat = location.lat * Math.PI / 180;
      const y = Math.floor((1 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) / Math.PI) / 2 * n);
      await expect.poll(() => tileRequests.get(page)!.has(`${location.zoom}/${x}/${y}`), { timeout: 10_000 }).toBe(true);
      await expect.poll(() => pixels(page), { timeout: 10_000 }).toContainEqual(tileColor(location.zoom, x, y));
      await expect(page.locator('#main .ol-layer canvas').first()).toBeVisible();
    });
  }
});

async function createStaticMarker(page: Page, map: OwnMap, location: Location) {
  map.markerName = 'Объект';
  await openObjects(page, map);
  await expect(viewRow(page, map.markerName)).toHaveCount(0);
  await page.locator('#header_main .btn_add[onclick="os.maps.objects.edit(\'\')"]').click();
  const form = page.locator('#form_edit_map_objects:visible');
  await form.locator('#name').fill(map.markerName);
  for (const key of ['lat', 'lon'] as const) await form.locator(`#${key}`).fill(String(location[key]));
  await form.locator('#color').click();
  await page.locator('#color_dialog_lite .QuickColor[title="#ff0000ff"]').click();
  await page.locator('#color_dialog_lite input.Ok').click();
  map.markerId = await saveOwned(page, '/save_map_object//', 'object_id', () => form.locator('#form_ok').click());
}

test('Карта сохраняет объект при отказе и восстановлении тайлов', { tag: ['@map', '@map10', '@base', '@case-0154'] }, async ({ page, onCleanup }, info) => {
  const location = { lat: 55.75, lon: 37.62, zoom: 12 };
  const map = await createMap(page, onCleanup, info, 'Карта', location);
  await createStaticMarker(page, map, location);
  const failedTiles = new Set<string>();
  const tileUrl = (url: URL) => /(^|\.)tile\.openstreetmap\.org$/.test(url.hostname) && /^\/\d+\/\d+\/\d+\.png$/.test(url.pathname);
  const blockTile = async (route: import('@playwright/test').Route) => { await route.abort('failed'); };
  page.on('requestfailed', request => { if (tileUrl(new URL(request.url()))) failedTiles.add(new URL(request.url()).pathname); });
  await page.route(tileUrl, blockTile);
  onCleanup(() => page.unroute(tileUrl, blockTile));
  const checkMarker = async () => {
    const coordinate = project(location);
    await expect.poll(async () => {
      const actual = await markerHit(page, map.markerId, coordinate);
      return !!actual && actual.every((value, i) => Math.abs(value - coordinate[i]) < 0.01);
    }).toBe(true);
    await expect.poll(() => pixels(page, coordinate)).toContainEqual([255, 0, 0, 255]);
  };
  await test.step('Открыть карту при недоступных тайлах', async () => {
    await openMap(page, map);
    await expect.poll(() => failedTiles.size, { message: 'Запросы тайлов действительно завершились ошибкой' }).toBeGreaterThan(0);
    await checkView(page, location);
    await checkMarker();
    await expect(page.locator('#div_msg')).toBeHidden();
    const path = info.outputPath('Объект без подложки.png');
    await page.screenshot({ path });
    await info.attach('Объект при отказе тайлов', { path, contentType: 'image/png' });
  });
  let reopened = 0;
  let navigated = 0;
  page.on('request', request => { if ([`/open_map/${map.id}/`, `/init_map/${map.id}/`].includes(new URL(request.url()).pathname)) reopened++; });
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigated++; });
  await test.step('Вернуть тайлы и изменить масштаб кнопкой карты', async () => {
    await page.unroute(tileUrl, blockTile);
    await page.locator('#main .ol-zoom-in').click();
    const zoom = location.zoom + 1;
    await checkView(page, { ...location, zoom });
    const n = 2 ** zoom;
    const x = Math.floor((location.lon + 180) / 360 * n);
    const radians = location.lat * Math.PI / 180;
    const y = Math.floor((1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2 * n);
    await expect.poll(() => tileRequests.get(page)!.has(`${zoom}/${x}/${y}`)).toBe(true);
    const world = 2 * Math.PI * 6378137;
    const samples = [0.25, 0.75].map(offset => [(x + offset) / n * world - world / 2, world / 2 - (y + 0.5) / n * world]);
    const center = project(location);
    const sample = samples.sort((a, b) => Math.hypot(...b.map((value, i) => value - center[i])) - Math.hypot(...a.map((value, i) => value - center[i])))[0];
    await expect.poll(() => pixels(page, sample)).toContainEqual(tileColor(zoom, x, y));
    await checkMarker();
    expect(reopened, 'Карта не переоткрывалась').toBe(0);
    expect(navigated, 'Страница не перезагружалась').toBe(0);
    const path = info.outputPath('Подложка восстановилась.png');
    await page.screenshot({ path });
    await info.attach('Подложка после восстановления', { path, contentType: 'image/png' });
    await info.attach('Отказ и восстановление тайлов', { body: JSON.stringify({ failedTiles: [...failedTiles], restoredTile: `${zoom}/${x}/${y}`, mapId: map.id, objectId: map.markerId, reopened, navigated }), contentType: 'application/json' });
  });
  await test.step('Перечитать сохранённые координаты карты и объекта', async () => {
    const form = await editMap(page, map);
    for (const key of ['lat', 'lon'] as const) await expect(form.locator(`#${key}`)).toHaveValue(String(location[key]));
    await expect(form.locator('#scale')).toHaveValue(String(location.zoom));
    await form.locator('#form_cancel').click();
    await openObjects(page, map);
    await page.locator(`#table_option tr[rec_id="${map.markerId}"] td.edit`).click();
    const marker = page.locator('#form_edit_map_objects:visible');
    for (const key of ['lat', 'lon'] as const) await expect(marker.locator(`#${key}`)).toHaveValue(String(location[key]));
    await marker.locator('#form_cancel').click();
  });
});

test.describe('Чтение карты по правам', () => {
  test.use({ isolatedUser: true, recoveryKinds: ['map', 'map_object', 'map_point', 'menu_item'] });

  test('Прямое чтение карты и объектов требует доступа', { tag: ['@map', '@map11', '@base', '@case-0155'] }, async ({ page, permissionData, onCleanup }, info) => {
    test.setTimeout(300_000);
    if (!permissionData) throw new Error('Не создан временный пользователь');
    const location = { lat: 55.75, lon: 37.62, zoom: 12 };
    const enterAdmin = async () => {
      await page.goto('/');
      if (await page.locator('#logout').isVisible()) await signOut(page);
      await signInAsAdmin(page);
      await openProject(page, projectName);
    };
    await enterAdmin();
    const map = await createMap(page, onCleanup, info, 'Карта', location);
    let pointId = '';
    let menuId = '';
    const openPlaces = async () => {
      await openViewList(page, 'Карты');
      const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/edit_map_points/${map.id}/` && r.ok());
      await page.locator(`#table_option tr[rec_id="${map.id}"] td.tag2[onclick*="os.maps.points.list"]`).click();
      await (await loaded).finished();
    };
    onCleanup(async () => {
      if (info.status !== info.expectedStatus) {
        const path = info.outputPath('Доступ перед очисткой.png');
        await page.screenshot({ path, timeout: 3000 });
        await info.attach('Доступ перед очисткой', { path, contentType: 'image/png' });
      }
      await enterAdmin();
      if (menuId) await deleteMenuLink(page, page.locator(`.devices_tree_title[item_id="${menuId}"]`));
      if (pointId) {
        await openPlaces();
        const row = page.locator(`#table_option tr[rec_id="${pointId}"]`);
        if (await row.count()) {
          const deleted = page.waitForResponse(r => new URL(r.url()).pathname === `/delete_map_point/${map.id}/` && r.request().method() === 'POST');
          await deleteViewRow(page, row, 'Удалить');
          expect((await (await deleted).json()).error).toBeFalsy();
        }
        await openPlaces();
        await expect(row).toHaveCount(0);
      }
    });
    await createStaticMarker(page, map, location);
    await openPlaces();
    await expect(viewRow(page, 'Зона')).toHaveCount(0);
    await page.locator('#header_main .btn_add[onclick="os.maps.points.edit(\'\')"]').click();
    const place = page.locator('#form_edit_map_points:visible');
    await place.locator('#name').fill('Зона');
    for (const key of ['lat', 'lon'] as const) await place.locator(`#${key}`).fill(String(location[key]));
    await place.locator('#radius_in').fill('500');
    pointId = await saveOwned(page, '/save_map_point//', 'point_id', () => place.locator('#form_ok').click());
    await ensureMenuLink(page, 'Ссылка', map.name, id => { menuId = id; });
    const menuRow = page.locator(`.devices_tree_title[item_id="${menuId}"]`);
    await setObjectAccess(page, menuRow, 'menu', 'user', true);
    const routes = [
      { path: `/open_map/${map.id}/`, text: map.name, viewer: true },
      { path: `/init_map/${map.id}/`, text: map.markerId, viewer: true },
      { path: `/edit_map_objects/${map.id}/`, text: map.markerId, viewer: false },
      { path: `/edit_map_object/${map.markerId}/`, text: map.markerName, viewer: false },
      { path: `/edit_map_points/${map.id}/`, text: pointId, viewer: false },
      { path: `/edit_map_point/${pointId}/`, text: 'Зона', viewer: false },
    ];
    const read = (path: string) => page.request.get(`${path}?project_id=${permissionData.ids.project}`, {
      headers: { 'X-Requested-With': 'XMLHttpRequest' }, maxRedirects: 0,
    });
    await test.step('Проверить маршруты на собственной карте под администратором', async () => {
      for (const route of routes) {
        const response = await read(route.path);
        expect(response.ok(), route.path).toBe(true);
        expect(await response.text(), route.path).toContain(route.text);
      }
      const response = await read(`/init_map/${map.id}/`);
      const data = await response.json();
      expect(data.objects.some((object: { object_id: string }) => object.object_id === map.markerId)).toBe(true);
      expect(data.points.some((point: { point_id: string }) => point.point_id === pointId)).toBe(true);
    });
    await setPermissionRights(page, permissionData, 'group', []);
    const results: unknown[] = [];
    for (const [personal, group] of [[false, false], [true, false], [true, true], [false, true], [false, false]]) {
      await test.step(`Доступ пользователя ${personal ? 'включён' : 'выключен'}, группы ${group ? 'включён' : 'выключен'}`, async () => {
        await openViewList(page, 'Карты');
        const row = page.locator(`#table_option tr[rec_id="${map.id}"]`);
        await setObjectAccess(page, row, 'map', 'user', personal);
        await setObjectAccess(page, row, 'map', 'group', group);
        await signOut(page);
        await signIn(page);
        await expect(page.locator('#prjName')).toContainText(projectName);
        await expect(page.locator('#panel_right [title="Карты"]')).toBeHidden();
        const allowed = personal || group;
        if (allowed) {
          const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/init_map/${map.id}/` && r.ok());
          await page.locator('#menu_main').getByText('Ссылка', { exact: true }).click();
          await (await loaded).finished();
          await expect.poll(() => page.evaluate(id => {
            const state = window as unknown as MapWindow & { os: { history: { data: { name: string; id: string } } } };
            const current = state.os.maps?.init?.data?.pointer?.map;
            const viewport = current?.getViewport();
            return state.os.history.data.name === 'open_map' && state.os.history.data.id === id
              && !!viewport?.isConnected && viewport.getBoundingClientRect().width > 0 && viewport.getBoundingClientRect().height > 0;
          }, map.id)).toBe(true);
          await expect.poll(() => markerHit(page, map.markerId, project(location))).toBeTruthy();
        }
        for (const route of routes) {
          const response = await read(route.path);
          const body = await response.text();
          const permitted = allowed && route.viewer;
          results.push({ personal, group, path: route.path, status: response.status(), permitted });
          if (permitted) {
            expect(response.ok(), route.path).toBe(true);
            expect(body, route.path).toContain(route.text);
            if (route.path.startsWith('/init_map/')) {
              const data = JSON.parse(body);
              expect(data.objects.some((object: { object_id: string }) => object.object_id === map.markerId)).toBe(true);
              expect(data.points.some((point: { point_id: string }) => point.point_id === pointId)).toBe(true);
            }
          } else {
            expect.soft([403, 404], `${route.path}: сервер отклоняет чтение`).toContain(response.status());
            for (const id of [map.id, map.markerId, pointId]) expect.soft(body, `${route.path}: нет собственных данных`).not.toContain(id);
          }
        }
        await info.attach('Ответы по правам', { body: JSON.stringify(results), contentType: 'application/json' });
        await enterAdmin();
      });
    }
  });
});

test.describe('Ввод координат', () => {
  test.use({ recoveryKinds: ['map', 'map_object', 'map_point'] });

  test('Сохранность и восстановление координат карты, объекта и места', { tag: ['@map', '@map09', '@base', '@case-0153'] }, async ({ page, onCleanup }, info) => {
    test.setTimeout(300_000);
    const location = { lat: 55.75, lon: 37.62, zoom: 12 };
    const map = await createMap(page, onCleanup, info, 'Карта', location);
    map.markerName = 'Объект';
    let pointId = '';
    const openPlaces = async () => {
      await openViewList(page, 'Карты');
      const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/edit_map_points/${map.id}/` && r.ok());
      await page.locator(`#table_option tr[rec_id="${map.id}"] td.tag2[onclick*="os.maps.points.list"]`).click();
      await (await loaded).finished();
    };
    onCleanup(async () => {
      await closeMessage(page);
      for (const selector of ['#form_edit_map_points', '#form_edit_map_objects', '#form_edit_map']) {
        const form = page.locator(`${selector}:visible`);
        if (await form.isVisible()) await form.locator('#form_cancel').click();
      }
      if (!pointId) return;
      await openPlaces();
      const row = page.locator(`#table_option tr[rec_id="${pointId}"]`);
      if (await row.count()) {
        const deleted = page.waitForResponse(r => new URL(r.url()).pathname === `/delete_map_point/${map.id}/` && r.request().method() === 'POST');
        await deleteViewRow(page, row, 'Удалить');
        const response = await deleted;
        expect(response.ok()).toBe(true);
        expect((await response.json()).error).toBeFalsy();
      }
      await openPlaces();
      await expect(row).toHaveCount(0);
    });
    await test.step('Создать объект и место с правильными координатами', async () => {
      await openObjects(page, map);
      await expect(viewRow(page, map.markerName)).toHaveCount(0);
      await page.locator('#header_main .btn_add[onclick="os.maps.objects.edit(\'\')"]').click();
      const form = page.locator('#form_edit_map_objects:visible');
      await form.locator('#name').fill(map.markerName);
      for (const key of ['lat', 'lon'] as const) await form.locator(`#${key}`).fill(String(location[key]));
      map.markerId = await saveOwned(page, '/save_map_object//', 'object_id', () => form.locator('#form_ok').click());
      await openPlaces();
      await expect(viewRow(page, 'Зона')).toHaveCount(0);
      await page.locator('#header_main .btn_add[onclick="os.maps.points.edit(\'\')"]').click();
      const place = page.locator('#form_edit_map_points:visible');
      await place.locator('#name').fill('Зона');
      for (const key of ['lat', 'lon'] as const) await place.locator(`#${key}`).fill(String(location[key]));
      await place.locator('#radius_in').fill('500');
      pointId = await saveOwned(page, '/save_map_point//', 'point_id', () => place.locator('#form_ok').click());
    });
    const results: unknown[] = [];
    for (const target of [
      { name: 'Карта', id: map.id, form: '#form_edit_map', path: `/save_map/${map.id}/`, kind: 'map' },
      { name: 'Объект', id: map.markerId, form: '#form_edit_map_objects', path: `/save_map_object/${map.markerId}/`, kind: 'object' },
      { name: 'Зона', id: pointId, form: '#form_edit_map_points', path: `/save_map_point/${pointId}/`, kind: 'point' },
    ]) {
      const edit = async () => {
        if (target.kind === 'map') return editMap(page, map);
        if (target.kind === 'object') await openObjects(page, map);
        else await openPlaces();
        await page.locator(`#table_option tr[rec_id="${target.id}"] td.edit`).click();
        const form = page.locator(`${target.form}:visible`);
        await expect(form).toBeVisible();
        return form;
      };
      const position = () => page.evaluate(({ id, kind }) => {
        const map = (window as MapWindow).os!.maps!.init!.data!.pointer!.map!;
        if (kind === 'map') return map.getView().getCenter() || null;
        const feature = map.getLayers().getArray().flatMap(layer => layer.getSource().getFeatures?.() || []).find(feature => feature.get('id') === id);
        const geometry = feature?.getGeometry() as { getCenter?(): number[]; getCoordinates?(): number[] } | undefined;
        return geometry?.getCenter?.() || geometry?.getCoordinates?.() || null;
      }, { id: target.id, kind: target.kind });
      await openMap(page, map);
      await expect.poll(async () => {
        const actual = await position();
        return !!actual && actual.every((value, i) => Math.abs(value - project(location)[i]) < 0.01);
      }, { message: `${target.name}: исходная позиция загружена` }).toBe(true);
      let captured = false;
      for (const input of [
        { key: 'lat', value: '' }, { key: 'lon', value: '' },
        { key: 'lat', value: 'abc' }, { key: 'lon', value: 'abc' },
        { key: 'lat', value: '-90.000001' }, { key: 'lat', value: '90.000001' },
        { key: 'lon', value: '-180.000001' }, { key: 'lon', value: '180.000001' },
      ]) await test.step(`${target.name}: ${input.key === 'lat' ? 'широта' : 'долгота'} ${input.value || 'пустая'}`, async () => {
        const form = await edit();
        for (const key of ['lat', 'lon'] as const) await expect(form.locator(`#${key}`)).toHaveValue(String(location[key]));
        await form.locator(`#${input.key}`).fill(input.value);
        const entered = await form.locator(`#${input.key}`).inputValue();
        let response: import('@playwright/test').Response | undefined;
        const receive = (current: import('@playwright/test').Response) => {
          if (new URL(current.url()).pathname === target.path && current.request().method() === 'POST') response = current;
        };
        page.on('response', receive);
        try {
          await form.locator('#form_ok').click();
          await expect.poll(async () => !!response || await page.locator('#div_msg.msg_error').isVisible(), { message: 'Сохранение завершилось или показана ошибка ввода' }).toBe(true);
        } finally { page.off('response', receive); }
        const result = response ? await response.json() : null;
        const body = response ? JSON.parse(response.request().postData()!) : null;
        const sent = body ? { lat: body.lat, lon: body.lon } : null;
        const rejected = !!result?.error || await page.locator('#div_msg.msg_error').isVisible();
        if (response) expect(response.ok() || rejected && [400, 422].includes(response.status()), 'Ответ сохранения или ошибка валидации').toBe(true);
        await closeMessage(page);
        if (await form.isVisible()) await form.locator('#form_cancel').click();
        const fresh = await edit();
        const saved = { lat: await fresh.locator('#lat').inputValue(), lon: await fresh.locator('#lon').inputValue() };
        await fresh.locator('#form_cancel').click();
        await openMap(page, map);
        const actual = await position();
        const positioned = !!actual && actual.length === 2 && actual.every(Number.isFinite);
        const unchanged = saved.lat === String(location.lat) && saved.lon === String(location.lon);
        const other = input.key === 'lat' ? 'lon' : 'lat';
        const numeric = saved.lat.trim() !== '' && saved.lon.trim() !== '' && Number.isFinite(Number(saved.lat)) && Number.isFinite(Number(saved.lon));
        const projectable = numeric && Math.abs(Number(saved.lat)) < 85.05112878;
        let correct = saved[other] === String(location[other]);
        if (rejected || unchanged) {
          correct &&= unchanged && positioned && actual!.every((value, i) => Math.abs(value - project(location)[i]) < 0.01);
        } else if (input.key === 'lon' && input.value !== '' && Number.isFinite(Number(input.value)) && numeric) {
          const wrap = (value: number, period: number) => ((value + period / 2) % period + period) % period - period / 2;
          const expected = project({ lat: location.lat, lon: Number(input.value) });
          correct &&= numeric && Math.abs(wrap(Number(saved.lon) - Number(input.value), 360)) < 0.000001 && positioned
            && Math.abs(wrap(actual![0] - expected[0], 2 * Math.PI * 6378137)) < 0.01 && Math.abs(actual![1] - expected[1]) < 0.01;
        } else if (projectable) {
          const expected = project({ lat: Number(saved.lat), lon: Number(saved.lon) });
          correct &&= positioned && actual!.every((value, i) => Math.abs(value - expected[i]) < 0.01);
        }
        // Help не задаёт политику пустого/нечислового ввода и широты вне диапазона; это наблюдения, не проверка валидации.
        const policyUnspecified = !rejected && !unchanged && !(input.key === 'lon' && input.value !== '' && Number.isFinite(Number(input.value)) && numeric);
        results.push({ target: target.name, input, entered, sent, rejected, saved, actual, positioned, policyUnspecified, correct });
        if ((!correct || policyUnspecified) && !captured) {
          const path = info.outputPath(`${target.name} с некорректной координатой.png`);
          await page.screenshot({ path });
          await info.attach(`${target.name} перед восстановлением координат`, { path, contentType: 'image/png' });
          captured = true;
        }
        await info.attach(`${target.name}: ${input.key}=${input.value || 'пусто'}`, { body: JSON.stringify(results.at(-1)), contentType: 'application/json' });
        expect.soft(correct, 'Второе поле сохранено; отказ сохраняет прежнюю позицию, принятая числовая долгота эквивалентна вводу, геометрия соответствует сохранённым проецируемым координатам').toBe(true);
        const restore = await edit();
        for (const key of ['lat', 'lon'] as const) await restore.locator(`#${key}`).fill(String(location[key]));
        const savedResponse = page.waitForResponse(r => new URL(r.url()).pathname === target.path && r.request().method() === 'POST');
        await restore.locator('#form_ok').click();
        expect((await (await savedResponse).json()).error).toBeFalsy();
        const restored = await edit();
        for (const key of ['lat', 'lon'] as const) await expect(restored.locator(`#${key}`)).toHaveValue(String(location[key]));
        await restored.locator('#form_cancel').click();
        await openMap(page, map);
        await expect.poll(async () => {
          const coordinate = await position();
          return !!coordinate && coordinate.length === 2 && coordinate.every((value, i) => Number.isFinite(value) && Math.abs(value - project(location)[i]) < 0.01);
        }, { message: 'После восстановления загружена исходная позиция' }).toBe(true);
      });
    }
    await info.attach('Проверки координат', { body: JSON.stringify(results), contentType: 'application/json' });
  });
});

test.describe('Свойства маркера', () => {
  test.use({ isolatedUser: true, recoveryKinds: ['device', 'tag', 'map', 'map_object', 'mnemonic'] });

  test('Скорость маркера и открытие связанной схемы', { tag: ['@map', '@map06', '@base', '@case-0150'] }, async ({ page, context, onCleanup }, info) => {
    test.setTimeout(300_000);
    const deviceName = 'Устройство';
    const tagName = 'Скорость';
    const targetName = 'Схема';
    const caption = 'Текст';
    const location = { lat: 55.75, lon: 37.62, zoom: 12 };
    let targetId = '';
    let writer: Page | undefined;
    let editor: Page | undefined;
    const openMnemonics = async () => {
      const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/edit_mnemonics/' && r.ok());
      await page.locator('#panel_right [title="Мнемосхемы"]').click();
      await (await loaded).finished();
    };
    onCleanup(async () => {
      await writer?.close();
      if (editor && !editor.isClosed()) await editor.close();
      if (!targetId) return;
      await openMnemonics();
      const row = page.locator(`#table_option tr[rec_id="${targetId}"]`);
      if (await row.count()) {
        await expect(row.getByRole('cell', { name: targetName, exact: true })).toBeVisible();
        await deleteMnemonic(page, targetName);
      }
      await openMnemonics();
      await expect(row).toHaveCount(0);
    });

    let textId = '';
    await test.step('Создать схему для перехода по маркеру', async () => {
      await ensureMnemonic(page, targetName, id => { targetId = id; });
      editor = await openMnemonicEditor(page, targetName);
      try {
        const texts = editor.locator('#my_svg text');
        const before = await texts.evaluateAll(nodes => nodes.map(node => node.id));
        await editor.locator('[title="Текст"]').click();
        await editor.locator('#canvas').click({ position: { x: 200, y: 120 } });
        await expect(texts).toHaveCount(before.length + 1);
        textId = (await texts.evaluateAll(nodes => nodes.map(node => node.id))).find(id => !before.includes(id))!;
        expect(textId).toBeTruthy();
        await editor.locator('#table_option input[num_elem="14"]').fill(caption);
        await editor.locator('#table_option input[num_elem="14"]').press('Tab');
        await editor.locator('#table_option input[num_elem="16"]').fill('28');
        await editor.locator('#table_option input[num_elem="16"]').press('Tab');
        await saveMnemonicEditor(editor);
      } catch (error) {
        await editor.screenshot({ path: info.outputPath('Редактор схемы перед очисткой.png') }).catch(() => {});
        throw error;
      } finally { await editor.close(); editor = undefined; }
    });

    await createMapDevice(page, onCleanup, deviceName);
    await openDeviceTags(page, deviceName);
    const speedTag = await ensureVirtualTag(page, { id: 2, name: tagName, type: 'Float' });
    const speedTagId = (await speedTag.getAttribute('rec_id'))!;
    await expect(speedTag.locator('td[id^="v"]')).toHaveText('0');
    await setTagValue(page, tagName, 25.5);
    const map = await createMap(page, onCleanup, info, 'Карта', location);
    map.markerName = 'Объект';
    onCleanup(async () => {
      if (info.status !== info.expectedStatus) await page.screenshot({ path: info.outputPath('Свойства маркера перед очисткой.png') }).catch(() => {});
      await writer?.close(); writer = undefined;
      await page.goto('/');
      await expect(page.locator('#logout')).toBeVisible();
      await openProject(page, projectName);
    });

    await test.step('Привязать скорость и связанную схему', async () => {
      await openObjects(page, map);
      await page.locator('#header_main .btn_add[onclick="os.maps.objects.edit(\'\')"]').click();
      const form = page.locator('#form_edit_map_objects:visible');
      await form.locator('#name').fill(map.markerName);
      await form.locator('#lat').fill(String(location.lat));
      await form.locator('#lon').fill(String(location.lon));
      await chooseTag(page, form.locator('#spd_tag_path').locator('..'), deviceName, tagName);
      const picker = form.locator('#object_path').locator('..');
      const box = await picker.boundingBox();
      expect(box).not.toBeNull();
      await picker.click({ position: { x: box!.width - 6, y: box!.height / 2 } });
      const objects = page.locator('#form_select_data_nodes:visible');
      await objects.locator(`.devices_tree_title[name="${targetName}"]`).click();
      await objects.locator('#form_ok').click();
      await expect(form.locator('#object_path')).toHaveValue(targetName);
      await expect(form.locator('#open_object_id')).toHaveValue(targetId);
      await expect(form.locator('#open_type_id')).toHaveValue('4');
      map.markerId = await saveOwned(page, '/save_map_object/', 'object_id', () => form.locator('#form_ok').click());
      await openObjects(page, map);
      await page.locator(`#table_option tr[rec_id="${map.markerId}"] td.edit`).click();
      await expect(form.locator('#spd_tag_path')).toHaveValue(`${deviceName}//${tagName}`);
      await expect(form.locator('#object_path')).toHaveValue(targetName);
      await expect(form.locator('#open_object_id')).toHaveValue(targetId);
      await expect(form.locator('#open_type_id')).toHaveValue('4');
      await form.locator('#form_cancel').click();
    });

    await openMap(page, map);
    if (await page.locator('#visible_panel_legend').isVisible()) await page.locator('#visible_panel_legend').click();
    const legend = page.locator(`#legend_table tr[rec_id="${map.markerId}"]`);
    await expect(legend).toBeVisible();
    const shownSpeed = legend.locator('td[data-id="speed"]');
    await expect(shownSpeed).toHaveText('25.5');
    let reopenings = 0;
    let navigations = 0;
    page.on('request', request => {
      if ([`/open_map/${map.id}/`, `/init_map/${map.id}/`].includes(new URL(request.url()).pathname)) reopenings++;
    });
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++; });
    writer = await context.newPage();
    await writer.goto('/');
    await openProject(writer, projectName);
    await openTree(writer);
    await openDeviceTags(writer, deviceName);
    await expect(writer.locator(`#table_option tr[rec_id="${speedTagId}"] td[id^="v"]`)).toHaveText('25.5');
    for (const value of [0, 80]) {
      await test.step(`Показать скорость ${value} без переоткрытия карты`, async () => {
        await setTagValue(writer!, tagName, value);
        await expect.soft(shownSpeed, 'Легенда показывает текущее значение скорости').toHaveText(String(value));
        const actual = (await shownSpeed.textContent())?.trim();
        const sourceValue = (await writer!.locator(`#table_option tr[rec_id="${speedTagId}"] td[id^="v"]`).innerText()).trim();
        if (actual !== String(value)) await page.screenshot({ path: info.outputPath(`Скорость ${value} перед очисткой.png`) });
        await info.attach(`Скорость ${value}`, { body: JSON.stringify({ value, sourceValue, actual, reopenings, navigations }), contentType: 'application/json' });
        expect(reopenings).toBe(0);
        expect(navigations).toBe(0);
      });
    }
    await test.step('Открыть связанную схему по маркеру', async () => {
      const coordinate = project(location);
      await expect.poll(() => markerHit(page, map.markerId, coordinate)).toBeTruthy();
      const pixel = await page.evaluate(coordinate => (window as MapWindow).os!.maps!.init!.data!.pointer!.map!.getPixelFromCoordinate(coordinate), coordinate);
      const opened = page.waitForResponse(r => new URL(r.url()).pathname === `/open_mnemonic_popup/${targetId}/`);
      await page.locator('#main .ol-viewport').click({ position: { x: pixel[0], y: pixel[1] - 10 } });
      const response = await opened;
      expect(response.ok()).toBe(true);
      await response.finished();
      const popup = page.locator(`#popup_mnemonic_${targetId}`);
      await expect(popup).toBeVisible();
      const text = popup.frameLocator('iframe').locator(`text[id="${textId}"]`);
      await expect(text).toBeVisible();
      await expect.poll(() => text.evaluate(element => [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join('').trim())).toBe(caption);
    });
  });
});

test('Создание, перемещение и удаление маркера', { tag: ['@map', '@map04', '@base', '@case-0029'] }, async ({ page, onCleanup }, info) => {
  test.setTimeout(60_000);
  const map = await createMap(page, onCleanup, info, 'Карта', { lat: 55.75, lon: 37.62, zoom: 12 });
  const initial = { lat: 55.75, lon: 37.62 };
  const moved = { lat: 55.76, lon: 37.64 };
  map.markerName = 'Объект';
  await test.step('Создать статический маркер', async () => {
    await openObjects(page, map);
    await expect(page.locator('#table_option tr[rec_id]')).toHaveCount(0);
    await page.locator('#header_main .btn_add[onclick="os.maps.objects.edit(\'\')"]').click();
    const form = page.locator('#form_edit_map_objects');
    await form.locator('#name').fill(map.markerName);
    await form.locator('#lat').fill(String(initial.lat));
    await form.locator('#lon').fill(String(initial.lon));
    await expect(form.locator('#enabled')).toBeChecked();
    await form.locator('#color').click();
    const palette = page.locator('#color_dialog_lite');
    await palette.locator('.QuickColor[title="#ff0000ff"]').click();
    await palette.locator('input.Ok').click();
    const created = page.waitForResponse(r => new URL(r.url()).pathname === '/save_map_object//' && r.request().method() === 'POST', { timeout: 10_000 });
    await form.locator('#form_ok').click();
    const response = await created;
    const result = await response.json();
    map.markerId = claimId(result.object_id, map.knownIds);
    expect(response.ok()).toBe(true);
    expect(result.error).toBeFalsy();
    rememberCreated(page, map.markerId);
  });

  const checkMarker = async (location: typeof initial) => {
    const coordinate = project(location);
    await openMap(page, map);
    if (await page.locator('#visible_panel_legend').isVisible()) await page.locator('#visible_panel_legend').click();
    const legend = page.locator(`#legend_table tr[rec_id="${map.markerId}"]`);
    await expect(legend).toBeVisible();
    await expect(legend).toContainText(map.markerName);
    await expect.poll(async () => {
      const hit = await markerHit(page, map.markerId, coordinate);
      return !!hit && hit.every((value, i) => Math.abs(value - coordinate[i]) < 0.01);
    }).toBe(true);
    await expect.poll(() => pixels(page, coordinate)).toContainEqual([255, 0, 0, 255]);
  };
  await test.step('Перечитать маркер и увидеть его на карте', async () => {
    await openObjects(page, map);
    await page.locator(`#table_option tr[rec_id="${map.markerId}"] td.edit`).click();
    const form = page.locator('#form_edit_map_objects');
    await expect(form.locator('#name')).toHaveValue(map.markerName);
    for (const key of ['lat', 'lon'] as const) await expect(form.locator(`#${key}`)).toHaveValue(String(initial[key]));
    await expect(form.locator('#color')).toHaveCSS('background-color', 'rgb(255, 0, 0)');
    await form.locator('#form_cancel').click();
    await checkMarker(initial);
  });
  await test.step('Переместить и переименовать маркер', async () => {
    await openObjects(page, map);
    await page.locator(`#table_option tr[rec_id="${map.markerId}"] td.edit`).click();
    const form = page.locator('#form_edit_map_objects');
    const name = 'Новый объект';
    await form.locator('#name').fill(name);
    for (const key of ['lat', 'lon'] as const) await form.locator(`#${key}`).fill(String(moved[key]));
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === `/save_map_object/${map.markerId}/` && r.request().method() === 'POST', { timeout: 10_000 });
    await form.locator('#form_ok').click();
    expect((await (await saved).json()).error).toBeFalsy();
    map.markerName = name;
    await openObjects(page, map);
    await page.locator(`#table_option tr[rec_id="${map.markerId}"] td.edit`).click();
    await expect(form.locator('#name')).toHaveValue(name);
    for (const key of ['lat', 'lon'] as const) await expect(form.locator(`#${key}`)).toHaveValue(String(moved[key]));
    await form.locator('#form_cancel').click();
    await checkMarker(moved);
    expect(await markerHit(page, map.markerId, project(initial))).toBeNull();
    expect(await pixels(page, project(initial))).not.toContainEqual([255, 0, 0, 255]);
  });
  await test.step('Удалить маркер и сохранить карту', async () => {
    const deletedId = map.markerId;
    await removeMarker(page, map);
    await openMap(page, map);
    await expect(page.locator(`#legend_table tr[rec_id="${deletedId}"]`)).toHaveCount(0);
    const markerAbsent = () => page.evaluate(id => {
      const map = (window as MapWindow).os!.maps!.init!.data!.pointer!.map!;
      return map.getLayers().getArray().every(layer => !(layer.getSource().getFeatures?.() || []).some(feature => feature.get('id') === id));
    }, deletedId);
    await expect.poll(markerAbsent).toBe(true);
    await expect.poll(async () => (await pixels(page)).some(color => color[3] === 255)).toBe(true);
    // Окно наблюдения за повторным появлением после подгрузки, не SLA.
    await page.waitForTimeout(2000);
    expect(await markerAbsent()).toBe(true);
    for (const location of [initial, moved]) {
      const coordinate = project(location);
      expect(await markerHit(page, deletedId, coordinate)).toBeNull();
      expect(await pixels(page, coordinate)).not.toContainEqual([255, 0, 0, 255]);
    }
    await openViewList(page, 'Карты');
    await expect(viewRow(page, map.name)).toHaveAttribute('rec_id', map.id);
  });
});

test('Движение маркера по координатам из тегов', { tag: ['@map', '@map05', '@base', '@case-0030'] }, async ({ page, context, onCleanup }, info) => {
  test.setTimeout(300_000);
  const deviceName = 'Координаты';
  const names = ['Широта', 'Долгота'];
  const initial = { lat: 55.75, lon: 37.62 };
  let writer: Page | undefined;

  await test.step('Создать теги широты и долготы', async () => {
    await createMapDevice(page, onCleanup, deviceName);
    await openDeviceTags(page, deviceName);
    for (const [index, name] of names.entries()) {
      const tag = await ensureVirtualTag(page, { id: index + 2, name, type: 'Float' });
      await expect(tag.locator('td[id^="v"]')).toHaveText('0');
      await setTagValue(page, name, index ? initial.lon : initial.lat);
    }
  });

  const map = await createMap(page, onCleanup, info, 'Карта', { ...initial, zoom: 12 });
  map.markerName = 'Объект';
  onCleanup(async () => {
    if (info.status !== info.expectedStatus) await page.screenshot({ path: info.outputPath('Динамический маркер перед очисткой.png'), timeout: 3000 }).catch(() => {});
    if (await page.locator('#form_edit2').isVisible()) await page.locator('#form_edit2 .header > .close_form').click();
    await writer?.close();
  });
  await test.step('Привязать координаты маркера к тегам', async () => {
    await openObjects(page, map);
    await page.locator('#header_main .btn_add[onclick="os.maps.objects.edit(\'\')"]').click();
    const form = page.locator('#form_edit_map_objects');
    await form.locator('#name').fill(map.markerName);
    for (const [index, key] of ['lat', 'lon'].entries()) {
      await form.locator(`#${key}`).fill(String(index ? initial.lon : initial.lat));
      await chooseTag(page, form.locator(`#${key}_tag_path`).locator('..'), deviceName, names[index]);
    }
    await form.locator('#color').click();
    await page.locator('#color_dialog_lite .QuickColor[title="#ff0000ff"]').click();
    await page.locator('#color_dialog_lite input.Ok').click();
    const created = page.waitForResponse(r => new URL(r.url()).pathname === '/save_map_object//' && r.request().method() === 'POST', { timeout: 10_000 });
    await form.locator('#form_ok').click();
    const response = await created;
    const result = await response.json();
    map.markerId = claimId(result.object_id, map.knownIds);
    expect(response.ok()).toBe(true);
    expect(result.error).toBeFalsy();
    rememberCreated(page, map.markerId);
    await openObjects(page, map);
    await page.locator(`#table_option tr[rec_id="${map.markerId}"] td.edit`).click();
    for (const [index, key] of ['lat', 'lon'].entries()) {
      await expect(form.locator(`#${key}_tag_path`)).toHaveValue(`${deviceName}//${names[index]}`);
    }
    await form.locator('#form_cancel').click();
  });

  const checkPosition = async (location: typeof initial) => {
    const coordinate = project(location);
    await expect.poll(async () => {
      const hit = await markerHit(page, map.markerId, coordinate);
      return !!hit && hit.every((value, i) => Math.abs(value - coordinate[i]) < 1);
    }, { timeout: 15_000 }).toBe(true);
    await expect.poll(() => pixels(page, coordinate)).toContainEqual([255, 0, 0, 255]);
  };
  await openMap(page, map);
  await checkPosition(initial);
  writer = await context.newPage();
  await writer.goto('/');
  await openProject(writer, projectName);
  await openTree(writer);
  await openDeviceTags(writer, deviceName);
  for (const [index, name] of names.entries()) {
    await expect.poll(async () => Number(await writer!.locator('#table_option tr[rec_id]').filter({ has: writer!.getByRole('cell', { name, exact: true }) }).locator('td[id^="v"]').textContent())).toBe(index ? initial.lon : initial.lat);
  }
  let reopenings = 0;
  let navigations = 0;
  page.on('request', request => {
    if ([`/open_map/${map.id}/`, `/init_map/${map.id}/`].includes(new URL(request.url()).pathname)) reopenings++;
  });
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++; });
  let previous = initial;
  for (const [index, location] of [{ lat: 55.76, lon: 37.62 }, { lat: 55.76, lon: 37.64 }].entries()) {
    await test.step(index ? 'Изменить долготу и увидеть движение' : 'Изменить широту и увидеть движение', async () => {
      await setTagValue(writer!, names[index], index ? location.lon : location.lat);
      await checkPosition(location);
      expect(await markerHit(page, map.markerId, project(previous))).toBeNull();
      expect(await pixels(page, project(previous))).not.toContainEqual([255, 0, 0, 255]);
      expect(reopenings, 'Карта обновляется без повторного открытия').toBe(0);
      expect(navigations, 'Карта обновляется без навигации').toBe(0);
      previous = location;
    });
  }
});

test.describe('Геозоны', () => {
  test.use({ isolatedUser: true, recoveryKinds: ['device', 'tag', 'map', 'map_object', 'map_point'] });

  for (const scenario of [
    { title: 'Вход и выход объекта из геозоны', tag: '@map07', id: '@case-0151', boundary: false },
    { title: 'Повтор координаты и повторный вход в геозону', tag: '@map08', id: '@case-0152', boundary: true },
  ]) test(scenario.title, { tag: ['@map', scenario.tag, '@base', scenario.id] }, async ({ page, context, onCleanup }, info) => {
    const deviceName = 'Координаты';
    const names = ['Широта', 'Долгота'];
    const center = scenario.boundary ? { lat: 0.001, lon: 0.01, zoom: 15 } : { lat: 55.75, lon: 37.62, zoom: 13 };
    const radius = scenario.boundary ? 831 : 500;
    const outside = scenario.boundary ? { lat: center.lat, lon: 0.02 } : { lat: 55.76, lon: center.lon };
    const pointName = 'Зона';
    const showEvents = async () => {
      const input = page.locator('#select_alarms_events #check_events');
      if (!await input.isChecked()) await page.locator('#select_alarms_events').getByText('События', { exact: true }).click();
      await expect(input).toBeChecked();
      await expect(page.locator('#table_events')).toBeVisible();
    };
    let pointId = '';
    let writer: Page | undefined;
    let eventReadRequest: Request | undefined;
    const tagIds: string[] = [];
    await createMapDevice(page, onCleanup, deviceName);
    await openDeviceTags(page, deviceName);
    for (const [index, name] of names.entries()) {
      const tag = await ensureVirtualTag(page, { id: index + 2, name, type: 'Float' });
      tagIds.push((await tag.getAttribute('rec_id'))!);
      await expect(tag.locator('td[id^="v"]')).toHaveText('0');
      await setTagValue(page, name, index ? outside.lon : outside.lat);
    }
    const map = await createMap(page, onCleanup, info, 'Карта', center);
    map.markerName = 'Объект';
    const openPlaces = async () => {
      await openViewList(page, 'Карты');
      const loaded = page.waitForResponse(r => new URL(r.url()).pathname === `/edit_map_points/${map.id}/` && r.ok());
      await page.locator(`#table_option tr[rec_id="${map.id}"] td.tag2[onclick*="os.maps.points.list"]`).click();
      await (await loaded).finished();
      await expect(page.locator('#table_option')).toBeVisible();
    };
    onCleanup(async () => {
      if (info.status !== info.expectedStatus) await page.screenshot({ path: info.outputPath('Геозона перед очисткой.png'), timeout: 3000 }).catch(() => {});
      await writer?.close();
      await page.goto('/');
      await expect(page.locator('#logout')).toBeVisible();
      await openProject(page, projectName);
      if (!pointId) return;
      await openPlaces();
      const row = page.locator(`#table_option tr[rec_id="${pointId}"]`);
      if (await row.count()) {
        const deleted = page.waitForResponse(r => new URL(r.url()).pathname === `/delete_map_point/${map.id}/` && r.request().method() === 'POST');
        await deleteViewRow(page, row, 'Удалить');
        const response = await deleted;
        expect(response.ok()).toBe(true);
        expect((await response.json()).error).toBeFalsy();
      }
      await openPlaces();
      await expect(row).toHaveCount(0);
    });

    await test.step('Создать круглое место с записью событий', async () => {
      await openPlaces();
      await expect(viewRow(page, pointName)).toHaveCount(0);
      await page.locator('#header_main .btn_add[onclick="os.maps.points.edit(\'\')"]').click();
      const form = page.locator('#form_edit_map_points:visible');
      await form.locator('#name').fill(pointName);
      await form.locator('#lat').fill(String(center.lat));
      await form.locator('#lon').fill(String(center.lon));
      await form.locator('#radius_in').fill(String(radius));
      for (const key of ['enabled', 'is_event']) {
        const input = form.locator(`#${key}`);
        if (!await input.isChecked()) await input.locator('..').locator('span').click();
        await expect(input).toBeChecked();
      }
      pointId = await saveOwned(page, '/save_map_point/', 'point_id', () => form.locator('#form_ok').click());
      await openPlaces();
      await page.locator(`#table_option tr[rec_id="${pointId}"] td.edit`).click();
      await expect(form.locator('#name')).toHaveValue(pointName);
      await expect(form.locator('#lat')).toHaveValue(String(center.lat));
      await expect(form.locator('#lon')).toHaveValue(String(center.lon));
      await expect(form.locator('#radius_in')).toHaveValue(String(radius));
      await expect(form.locator('#enabled')).toBeChecked();
      await expect(form.locator('#is_event')).toBeChecked();
      await form.locator('#form_cancel').click();
    });

    await test.step('Привязать координаты объекта и включить запись событий', async () => {
      await openObjects(page, map);
      await page.locator('#header_main .btn_add[onclick="os.maps.objects.edit(\'\')"]').click();
      const form = page.locator('#form_edit_map_objects:visible');
      await form.locator('#name').fill(map.markerName);
      for (const [index, key] of ['lat', 'lon'].entries()) {
        await form.locator(`#${key}`).fill(String(index ? outside.lon : outside.lat));
        await chooseTag(page, form.locator(`#${key}_tag_path`).locator('..'), deviceName, names[index]);
      }
      for (const key of ['enabled', 'is_event']) {
        const input = form.locator(`#${key}`);
        if (!await input.isChecked()) await input.locator('..').locator('span').click();
        await expect(input).toBeChecked();
      }
      map.markerId = await saveOwned(page, '/save_map_object/', 'object_id', () => form.locator('#form_ok').click());
      await openObjects(page, map);
      await page.locator(`#table_option tr[rec_id="${map.markerId}"] td.edit`).click();
      for (const [index, key] of ['lat', 'lon'].entries()) await expect(form.locator(`#${key}_tag_path`)).toHaveValue(`${deviceName}//${names[index]}`);
      await expect(form.locator('#enabled')).toBeChecked();
      await expect(form.locator('#is_event')).toBeChecked();
      await form.locator('#form_cancel').click();
    });

    await openMap(page, map);
    await test.step('Увидеть сохранённую окружность на карте', async () => {
      const expectedCenter = project(center);
      const expectedRadius = radius / Math.cos(center.lat * Math.PI / 180);
      await expect.poll(() => page.evaluate(({ id, center, radius }) => {
        const map = (window as MapWindow).os!.maps!.init!.data!.pointer!.map!;
        const feature = map.getLayers().getArray().flatMap(layer => layer.getSource().getFeatures?.() || []).find(feature => feature.get('id') === id && feature.get('type') === 'point');
        const geometry = feature?.getGeometry() as { getCenter?(): number[]; getRadius?(): number } | undefined;
        const actual = geometry?.getCenter?.();
        return !!actual && actual.every((value, i) => Math.abs(value - center[i]) < 0.01) && Math.abs((geometry?.getRadius?.() ?? 0) - radius) < 0.01;
      }, { id: pointId, center: expectedCenter, radius: expectedRadius })).toBe(true);
    });
    const checkPosition = async (location: Pick<Location, 'lat' | 'lon'>, tolerance = 1) => {
      const expected = project(location);
      await expect.poll(async () => {
        const hit = await markerHit(page, map.markerId, expected);
        return !!hit && hit.every((value, i) => Math.abs(value - expected[i]) < tolerance);
      }, { timeout: 15_000 }).toBe(true);
    };
    await checkPosition(outside);
    await showEvents();
    writer = await context.newPage();
    if (scenario.boundary) writer.on('request', request => {
      const url = new URL(request.url());
      if (!eventReadRequest && request.method() === 'POST' && url.pathname === '/get_events/' &&
          url.origin === new URL(page.url()).origin && url.searchParams.get('project_id') === new URL(page.url()).searchParams.get('project_id')) eventReadRequest = request;
    });
    await writer.goto('/');
    await openProject(writer, projectName);
    await openTree(writer);
    await openDeviceTags(writer, deviceName);
    for (const [index, name] of names.entries()) await expect(viewRow(writer, name).locator('td[id^="v"]')).toHaveText(String(index ? outside.lon : outside.lat));
    const events = page.locator(`#table_events tr[event_id][map_id="${map.id}"][object_id="${map.markerId}"][point_id="${pointId}"]`);
    const baseline = new Set(await events.evaluateAll(rows => rows.map(row => row.getAttribute('event_id')!)));
    const observed = new Set(baseline);
    const transitions: { id: string; text: string }[] = [];
    if (scenario.boundary) {
      await expect.poll(() => !!eventReadRequest).toBe(true);
      const query = JSON.parse(eventReadRequest!.postData()!);
      expect(query.top_id).toBe(0);
      const readEvents = async () => {
        const response = await page.request.post(eventReadRequest!.url(), {
          data: JSON.stringify(query), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        });
        expect(response.ok()).toBe(true);
        const result = await response.json();
        expect(result.error).toBeFalsy();
        expect(Array.isArray(result.data)).toBe(true);
        const rows = (result.data as { event_id: string | number; map_id?: string; object_id?: string; point_id?: string; event_name?: string; txt?: string; data_name?: string }[])
          .filter(row => row.map_id === map.id && row.object_id === map.markerId && row.point_id === pointId)
          .map(row => ({ id: String(row.event_id), text: [row.event_name, row.txt, row.data_name].filter(Boolean).join(' ') }));
        return page.evaluate(rows => rows.map(row => ({ ...row,
          text: new DOMParser().parseFromString(row.text, 'text/html').body.textContent!.replace(/\s+/g, ' ').trim(),
        })), rows);
      };
      for (const initial of await readEvents()) { baseline.add(initial.id); observed.add(initial.id); }
      // Карта получает координаты с 6 знаками; точность подтверждаем её настоящей геометрией.
      const longitudeAt = (meters: number) => Number((center.lon + meters * 180 / (6378137 * Math.PI)).toFixed(6));
      const writeLongitude = async (value: number) => {
        const id = tagIds[1];
        const row = writer!.locator(`#table_option tr[rec_id="${id}"]`);
        await requireOwned(writer!, row);
        await row.locator('td[id^="v"]').click();
        const form = writer!.locator('#form_edit:visible');
        await form.locator('#value_tag').fill(String(value));
        const saved = writer!.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === `/set_value_tag/${id}/`);
        await form.locator('#btn_set_form_value_tag').click();
        const response = await saved;
        expect(response.ok()).toBe(true);
        await response.finished();
        await expect(form).toHaveCount(0);
        await expect.poll(async () => Number(await row.locator('td[id^="v"]').textContent())).toBe(value);
        await checkPosition({ lat: center.lat, lon: value }, 0.001);
      };
      const expectTransition = async (direction: 'прибыл в место' | 'покинул место') => {
        await expect.poll(async () => (await readEvents()).filter(row => !observed.has(row.id)).length, { timeout: 15_000 }).toBe(1);
        const fresh = (await readEvents()).filter(row => !observed.has(row.id));
        expect(fresh).toHaveLength(1);
        expect(fresh[0].text.replace(/\s+/g, ' ')).toContain(`Объект «${map.markerName}» ${direction} «${pointName}»`);
        observed.add(fresh[0].id);
        transitions.push(fresh[0]);
      };
      const expectNoTransition = async (action: () => Promise<void>) => {
        await action();
        // shortcut: окно 3 с не является SLA и не исключает более позднее событие.
        for (let second = 0; second < 3; second++) {
          await page.waitForTimeout(1000);
          expect((await readEvents()).filter(row => !observed.has(row.id))).toEqual([]);
        }
      };
      await test.step('Ввести объект в центр места и увидеть событие', async () => {
        await writeLongitude(center.lon);
        await expectTransition('прибыл в место');
      });
      await test.step('Повторить координату внутри без лишних событий', async () => {
        await expectNoTransition(async () => {
          await writeLongitude(center.lon);
          await writeLongitude(center.lon);
          await writeLongitude(Number((center.lon + 0.000001).toFixed(6)));
        });
        await page.screenshot({ path: info.outputPath('Повтор координаты внутри места.png') });
      });
      await test.step('Вывести объект из места и увидеть отдельное событие', async () => {
        await writeLongitude(outside.lon);
        await expectTransition('покинул место');
        expect((await readEvents()).filter(row => !baseline.has(row.id))).toHaveLength(2);
      });
      await test.step('Повторно ввести объект внутрь места', async () => {
        const longitude = longitudeAt(radius * 0.75);
        await writeLongitude(longitude);
        const actual = await markerHit(page, map.markerId, project({ lat: center.lat, lon: longitude }));
        expect(actual).not.toBeNull();
        const projectedDistance = Math.hypot(actual![0] - project(center)[0], actual![1] - project(center)[1]);
        const projectedRadius = radius / Math.cos(center.lat * Math.PI / 180);
        expect(projectedDistance / projectedRadius).toBeGreaterThan(0.74);
        expect(projectedDistance / projectedRadius).toBeLessThan(0.76);
        let fresh: { id: string; text: string }[] = [];
        await expect.soft.poll(async () => {
          fresh = (await readEvents()).filter(row => !observed.has(row.id));
          return fresh.length;
        },
          { timeout: 15_000, message: 'Повторный вход внутри места записан в журнал' }).toBe(1);
        await info.attach('Повторный вход', { body: JSON.stringify({ mapId: map.id, objectId: map.markerId, pointId, center, longitude, radius,
          actualCoordinate: actual, projectedRadius, projectedDistance, observationMs: 15_000, newEvents: fresh,
          controlEvents: transitions }), contentType: 'application/json' });
        await page.screenshot({ path: info.outputPath('Повторный вход перед очисткой.png') });
        if (fresh.length === 1) {
          expect(fresh[0].text).toContain(`Объект «${map.markerName}» прибыл в место «${pointName}»`);
          observed.add(fresh[0].id);
          transitions.push(fresh[0]);
        }
        expect((await readEvents()).filter(row => !baseline.has(row.id))).toHaveLength(transitions.length);
      });
    } else for (const [index, location] of [center, { lat: 55.74, lon: center.lon }].entries()) {
      await test.step(index ? 'Вывести объект из места и увидеть событие' : 'Ввести объект в место и увидеть событие', async () => {
        await setTagValue(writer!, names[0], location.lat);
        await checkPosition(location);
        await expect.poll(async () => events.evaluateAll((rows, before) => rows.filter(row => !before.includes(row.getAttribute('event_id')!)).length, [...baseline]), { timeout: 15_000 }).toBe(index + 1);
        const current = await events.evaluateAll(rows => rows.map(row => ({ id: row.getAttribute('event_id')!, text: (row as HTMLElement).innerText })));
        const fresh = current.filter(row => !observed.has(row.id));
        expect(fresh).toHaveLength(1);
        const event = fresh[0];
        expect(event.text.replace(/\s+/g, ' ')).toContain(`Объект «${map.markerName}» ${index ? 'покинул место' : 'прибыл в место'} «${pointName}»`);
        expect(event.text).toContain(map.name);
        await expect(page.locator(`#table_events tr[event_id="${event.id}"]`)).toBeVisible();
        observed.add(event.id);
        transitions.push(event);
        await info.attach(index ? 'События после выхода' : 'События после входа', { body: JSON.stringify({ mapId: map.id, objectId: map.markerId, pointId, latitude: location.lat, events: current.filter(row => !baseline.has(row.id)) }), contentType: 'application/json' });
        await page.screenshot({ path: info.outputPath(index ? 'Выход из геозоны.png' : 'Вход в геозону.png') });
      });
    }
    await test.step('Перечитать сохранённые события после обновления страницы', async () => {
      await page.reload();
      await expect(page.locator('#logout')).toBeVisible();
      await openProject(page, projectName);
      await showEvents();
      for (const event of transitions) {
        const row = page.locator(`#table_events tr[event_id="${event.id}"][map_id="${map.id}"][object_id="${map.markerId}"][point_id="${pointId}"]`);
        await expect(row).toBeVisible();
        if (scenario.boundary) {
          await expect(row).toContainText(map.markerName);
          await expect(row).toContainText(pointName);
          await expect(row).toContainText(event.text.includes('прибыл в место') ? 'прибыл в место' : 'покинул место');
        } else await expect.poll(() => row.innerText()).toBe(event.text);
      }
      if (scenario.boundary) await page.screenshot({ path: info.outputPath('Сохранённые события геозоны.png') });
    });
  });
});

test('Цвет маркера из тега', { tag: ['@map', '@map06', '@base', '@case-0031'] }, async ({ page, context, onCleanup }, info) => {
  test.setTimeout(300_000);
  const deviceName = 'Устройство';
  const tagName = 'Цвет';
  const location = { lat: 55.75, lon: 37.62, zoom: 12 };
  let writer: Page | undefined;
  await test.step('Создать тег цвета', async () => {
    await createMapDevice(page, onCleanup, deviceName);
    await openDeviceTags(page, deviceName);
    await expect(viewRow(page, tagName)).toHaveCount(0);
    await page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click();
    const form = page.locator('#form_edit_tag');
    await form.locator('#adress').fill('2');
    await form.locator('#title').fill(tagName);
    await form.locator('#type_signal_tag').selectOption({ label: 'Virtual' });
    for (const id of ['format_value', 'format_value_out']) await form.locator(`#${id}`).selectOption({ label: 'Int' });
    await form.locator('#default_value').fill('0');
    await saveOwned(page, '/save_tag/', 'tag_id', () => form.locator('#form_ok').click());
    const row = viewRow(page, tagName);
    await expect(row.locator('td[id^="v"]')).toHaveText('0');
    await row.locator('td.edit').click();
    for (const id of ['format_value', 'format_value_out']) await expect(form.locator(`#${id} option:checked`)).toHaveText('Int');
    await form.locator('#form_cancel').click();
    await setTagValue(page, tagName, 16711680);
  });
  const map = await createMap(page, onCleanup, info, 'Карта', location);
  map.markerName = 'Объект';
  onCleanup(async () => {
    if (info.status !== info.expectedStatus) await page.screenshot({ path: info.outputPath('Цвет маркера перед очисткой.png'), timeout: 3000 }).catch(() => {});
    if (await page.locator('#form_edit2').isVisible()) await page.locator('#form_edit2 .header > .close_form').click();
    await writer?.close();
  });
  await test.step('Привязать цвет маркера к тегу', async () => {
    await openObjects(page, map);
    await page.locator('#header_main .btn_add[onclick="os.maps.objects.edit(\'\')"]').click();
    const form = page.locator('#form_edit_map_objects');
    await form.locator('#name').fill(map.markerName);
    await form.locator('#lat').fill(String(location.lat));
    await form.locator('#lon').fill(String(location.lon));
    await chooseTag(page, form.locator('#clr_tag_path').locator('..'), deviceName, tagName);
    const created = page.waitForResponse(r => new URL(r.url()).pathname === '/save_map_object//' && r.request().method() === 'POST', { timeout: 10_000 });
    await form.locator('#form_ok').click();
    const response = await created;
    const result = await response.json();
    map.markerId = claimId(result.object_id, map.knownIds);
    expect(response.ok()).toBe(true);
    expect(result.error).toBeFalsy();
    rememberCreated(page, map.markerId);
    await openObjects(page, map);
    await page.locator(`#table_option tr[rec_id="${map.markerId}"] td.edit`).click();
    await expect(form.locator('#clr_tag_path')).toHaveValue(`${deviceName}//${tagName}`);
    await form.locator('#form_cancel').click();
  });
  await openMap(page, map);
  if (await page.locator('#visible_panel_legend').isVisible()) await page.locator('#visible_panel_legend').click();
  const legend = page.locator(`#legend_table tr[rec_id="${map.markerId}"]`);
  await expect(legend).toBeVisible();
  await expect(legend).toContainText(map.markerName);
  const coordinate = project(location);
  const checkColor = async (rgb: number[]) => {
    await expect.poll(() => pixels(page, coordinate), { timeout: 15_000 }).toContainEqual([...rgb, 255]);
    await expect.poll(async () => {
      const hit = await markerHit(page, map.markerId, coordinate);
      return !!hit && hit.every((value, i) => Math.abs(value - coordinate[i]) < 1);
    }).toBe(true);
    const expected = `rgb(${rgb.join(', ')})`;
    // Мягкая проверка легенды позволяет проверить остальные цвета при её рассинхронизации.
    await expect.soft(legend.locator('p.marker_obj')).toHaveCSS('background-color', expected, { timeout: 15_000 });
    const actual = await legend.locator('p.marker_obj').evaluate(el => getComputedStyle(el).backgroundColor);
    await info.attach(`Цвет ${rgb.join('-')}`, { body: JSON.stringify({ rgb, value: 65536 * rgb[0] + 256 * rgb[1] + rgb[2], legend: actual, canvas: await pixels(page, coordinate) }), contentType: 'application/json' });
    if (actual !== expected) await page.screenshot({ path: info.outputPath(`Цвет ${rgb.join('-')}.png`) });
  };
  await test.step('Увидеть красный маркер', async () => {
    await checkColor([255, 0, 0]);
  });
  writer = await context.newPage();
  await writer.goto('/');
  await openProject(writer, projectName);
  await openTree(writer);
  await openDeviceTags(writer, deviceName);
  await expect(viewRow(writer, tagName).locator('td[id^="v"]')).toHaveText('16711680');
  let reopenings = 0;
  let navigations = 0;
  page.on('request', request => {
    if ([`/open_map/${map.id}/`, `/init_map/${map.id}/`].includes(new URL(request.url()).pathname)) reopenings++;
  });
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++; });
  for (const [title, rgb] of [['Сменить цвет на синий', [0, 0, 255]], ['Сменить цвет на зелёный', [0, 255, 0]]] as const) {
    await test.step(title, async () => {
      const value = 65536 * rgb[0] + 256 * rgb[1] + rgb[2];
      await setTagValue(writer!, tagName, value);
      await checkColor([...rgb]);
      expect(reopenings, 'Цвет обновляется без повторного открытия карты').toBe(0);
      expect(navigations, 'Цвет обновляется без навигации').toBe(0);
    });
  }
});
