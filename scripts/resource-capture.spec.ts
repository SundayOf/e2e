import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecoveryJournal } from '../tests/helpers/recovery-journal';
import { captureResources, resourceRows } from '../tests/helpers/resource-capture';
import { requireOwned, saveOwned } from '../tests/helpers/owned';

for (const returnedId of ['796', 796]) test(`Numeric project ID returned as ${typeof returnedId} survives capture and deletion`, async ({ browser }) => {
  const foreign = ['795', '4', '6', '2', '1'.repeat(32)];
  const id = String(returnedId);
  let present = false;
  const deleted: string[] = [];
  const directory = mkdtempSync(join(tmpdir(), 'numeric-project-'));
  const server = createServer((request, response) => {
    if (request.url === '/save_project//') {
      present = true;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ error: false, project_id: returnedId }));
    } else if (request.url === '/delete_project/') {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        const { ids } = JSON.parse(body);
        deleted.push(...ids);
        if (ids.includes(id)) present = false;
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ error: false, ids }));
      });
    } else {
      const ids = present ? [...foreign, id] : foreign;
      response.end(`<table id="table_option">${ids.map(id => `<tr rec_id="${id}"><td>Project</td></tr>`).join('')}</table>`);
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing port');
  const origin = `http://127.0.0.1:${address.port}`;
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(origin);
    const scope = { baseURL: origin, project: 'test', admin: 'test' };
    let journal = new RecoveryJournal(directory, scope);
    let stop = await captureResources(context, origin, journal, ['project']);
    expect(await saveOwned(page, '/save_project/', 'project_id', () => page.evaluate(() => {
      void fetch('/save_project//', { method: 'POST', body: JSON.stringify({ name: 'Проект' }) });
    }))).toBe(id);
    await stop();
    journal = new RecoveryJournal(directory, scope);
    expect(journal.read()).toEqual({ pending: [], resources: [{ kind: 'project', id, name: 'Проект' }] });
    await page.reload();
    await requireOwned(page, page.locator(`tr[rec_id="${id}"]`), 'rec_id', 'project');
    await expect(requireOwned(page, page.locator(`tr[rec_id="${id}"]`))).rejects.toThrow();
    await expect(requireOwned(page, page.locator('tr[rec_id="795"]'), 'rec_id', 'project')).rejects.toThrow();
    stop = await captureResources(context, origin, journal, ['project']);
    await page.evaluate(async id => {
      const response = await fetch('/delete_project/', { method: 'POST', body: JSON.stringify({ ids: [id] }) });
      if (!response.ok) throw Error('Deletion failed');
    }, id);
    await stop();
    expect(deleted).toEqual([id]);
    expect(journal.read()).toEqual({ pending: [], resources: [] });
    expect((await resourceRows(context, origin, { kind: 'project' })).map(row => row.id)).toEqual(foreign);
  } finally {
    await context.close();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const projectId of [[796], { id: 796 }, true, null]) test(`Malformed project ID ${JSON.stringify(projectId)} never grants ownership`, async ({ browser }) => {
  const directory = mkdtempSync(join(tmpdir(), 'invalid-project-'));
  const server = createServer((request, response) => {
    if (request.url === '/save_project//') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ project_id: projectId }));
    } else response.end('<table id="table_option"></table>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing port');
  const origin = `http://127.0.0.1:${address.port}`;
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(origin);
    const journal = new RecoveryJournal(directory, { baseURL: origin, project: 'test', admin: 'test' });
    const stop = await captureResources(context, origin, journal, ['project']);
    const failed = await page.evaluate(async () => {
      try { await fetch('/save_project//', { method: 'POST', body: JSON.stringify({ name: 'Проект' }) }); return false; }
      catch { return true; }
    });
    expect(failed).toBe(true);
    await expect(stop()).rejects.toThrow('Invalid project response ID');
    expect(journal.read().resources).toEqual([]);
    expect(journal.read().pending).toHaveLength(1);
  } finally {
    await context.close();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Map recovery preserves the places count before deleting its parent', async ({ browser }) => {
  const id = '1'.repeat(32);
  const server = createServer((request, response) => response.end(`<table id="table_option"><tr rec_id="${id}">
    <td class="tag2" onclick="os.maps.points.list()">1</td></tr></table>`));
  await new Promise<void>(accept => server.listen(0, '127.0.0.1', accept));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server port');
  const context = await browser.newContext();
  try {
    await context.newPage();
    const rows = await resourceRows(context, `http://127.0.0.1:${address.port}`, { kind: 'map' });
    expect(rows).toEqual([{ id, children: [], system: false, places: 1 }]);
  } finally {
    await context.close();
    await new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept()));
  }
});

for (const kind of ['map', 'map_object', 'map_point'] as const) test(`Creation and deletion of ${kind} persist ownership at the response boundary`, async ({ browser }) => {
  const id = '1'.repeat(32);
  const parent = '2'.repeat(32);
  const list = kind === 'map' ? '/edit_maps/' : `/edit_${kind}s/${parent}/`;
  const deletion = kind === 'map' ? '/delete_map/' : `/delete_${kind}/${parent}/`;
  const key = { map: 'map_id', map_object: 'object_id', map_point: 'point_id' }[kind];
  let exists = false;
  const directory = mkdtempSync(join(tmpdir(), 'capture-resources-'));
  const server = createServer((request, response) => {
    if (request.url === `/save_${kind}//`) {
      exists = true;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ [key]: id }));
    } else if (request.url === deletion) {
      exists = false;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ ids: [id] }));
    } else if (request.url === list) {
      response.end(`<table id="table_option">${exists ? `<tr rec_id="${id}"><td>Map</td></tr>` : ''}</table>`);
    } else response.end('<!doctype html><title>Resource capture check</title>');
  });
  await new Promise<void>(accept => server.listen(0, '127.0.0.1', accept));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server port');
  const origin = `http://127.0.0.1:${address.port}`;
  const context = await browser.newContext();
  const page = await context.newPage();
  const journal = new RecoveryJournal(directory, { baseURL: origin, project: 'test', admin: 'operator' });
  const stop = await captureResources(context, origin, journal, [kind]);
  try {
    await page.goto(origin);
    await page.evaluate(async ({ kind, parent }) => {
      const response = await fetch(`/save_${kind}//`, { method: 'POST', body: JSON.stringify({ name: 'Map', map_id: parent }) });
      if (!response.ok) throw new Error('Creation failed');
      await response.json();
    }, { kind, parent });
    expect(journal.read().resources.map(item => item.id)).toEqual([id]);
    expect(journal.read().pending).toEqual([]);
    await page.evaluate(async deletion => { await fetch(deletion, { method: 'POST', body: '{}' }); }, deletion);
    expect(journal.read().resources).toEqual([]);
    await stop();
  } finally {
    await context.close();
    await new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept()));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('File recovery inventories foreign descendants in sibling children containers', async ({ browser }) => {
  const root = '1'.repeat(32), foreign = '2'.repeat(32);
  const server = createServer((request, response) => response.end(`<div id="main"><div id="tree_${root}"><span class="devices_tree_title" item_id="${root}">Folder</span></div>
    <div id="children_${root}"><div id="tree_${foreign}"><span class="devices_tree_title" item_id="${foreign}">Existing file</span></div></div></div>`));
  await new Promise<void>(accept => server.listen(0, '127.0.0.1', accept));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server port');
  const context = await browser.newContext();
  try {
    await context.newPage();
    const rows = await resourceRows(context, `http://127.0.0.1:${address.port}`, { kind: 'file_item' });
    expect(rows.find(row => row.id === root)?.children).toEqual([foreign]);
  } finally {
    await context.close();
    await new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept()));
  }
});

for (const kind of ['tag', 'map_point'] as const) for (const missingStatus of [403, 404]) test(`Missing ${kind} list ${missingStatus} requires a fresh read proving its parent was deleted`, async ({ browser }) => {
  const device = '1'.repeat(32);
  let present = false;
  const server = createServer((request, response) => {
    if (kind === 'tag' && request.url === '/edit_devices/') response.end(`<div id="main">${present ? `<span class="devices_tree_title" node_id="${device}"></span>` : ''}</div>`);
    else if (kind === 'map_point' && request.url === '/edit_maps/') response.end(`<table id="table_option">${present ? `<tr rec_id="${device}"></tr>` : ''}</table>`);
    else { response.statusCode = missingStatus; response.end('Missing'); }
  });
  await new Promise<void>(accept => server.listen(0, '127.0.0.1', accept));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server port');
  const context = await browser.newContext();
  try {
    await context.newPage();
    const read = () => resourceRows(context, `http://127.0.0.1:${address.port}`, { kind, parent: device });
    expect(await read()).toEqual([]);
    present = true;
    await expect(read()).rejects.toThrow(String(missingStatus));
  } finally {
    await context.close();
    await new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept()));
  }
});

for (const missingStatus of [403, 404]) test(`Missing project contents ${missingStatus} requires proof that the project was deleted`, async ({ browser }) => {
  const projectId = '2'.repeat(32);
  let present = false;
  const server = createServer((request, response) => {
    if (request.url === '/edit_projects/') response.end(`<table id="table_option">${present ? `<tr rec_id="${projectId}"></tr>` : ''}</table>`);
    else { response.statusCode = missingStatus; response.end('Missing'); }
  });
  await new Promise<void>(accept => server.listen(0, '127.0.0.1', accept));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server port');
  const context = await browser.newContext();
  try {
    await context.newPage();
    const read = () => resourceRows(context, `http://127.0.0.1:${address.port}`, { kind: 'tag', parent: '1'.repeat(32), projectId });
    expect(await read()).toEqual([]);
    present = true;
    await expect(read()).rejects.toThrow(String(missingStatus));
  } finally {
    await context.close();
    await new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept()));
  }
});

test('Global project list is read without a deleted project context', async ({ browser }) => {
  const projectId = '2'.repeat(32);
  const server = createServer((request, response) => {
    if (request.url === '/edit_projects/') response.end('<table id="table_option"></table>');
    else { response.statusCode = 403; response.end('Missing project'); }
  });
  await new Promise<void>(accept => server.listen(0, '127.0.0.1', accept));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server port');
  const context = await browser.newContext();
  try {
    await context.newPage();
    expect(await resourceRows(context, `http://127.0.0.1:${address.port}`, { kind: 'project', projectId })).toEqual([]);
  } finally {
    await context.close();
    await new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept()));
  }
});

test('Device status row is distinguished by server structure, never by its display name', async ({ browser }) => {
  const server = createServer((request, response) => response.end(`<table id="table_option">
    <tr rec_id="${'1'.repeat(32)}"><td class="status_device">StatusDevice</td></tr>
    <tr rec_id="${'2'.repeat(32)}"><td>StatusDevice</td></tr></table>`));
  await new Promise<void>(accept => server.listen(0, '127.0.0.1', accept));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server port');
  const context = await browser.newContext();
  try {
    await context.newPage();
    const rows = await resourceRows(context, `http://127.0.0.1:${address.port}`, { kind: 'tag', parent: '3'.repeat(32) });
    expect(rows.map(row => 'system' in row && row.system)).toEqual([true, false]);
  } finally {
    await context.close();
    await new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept()));
  }
});

test('Sections and their rows have separate ID namespaces and sibling scopes', async ({ browser }) => {
  const server = createServer((request, response) => response.end(`<div id="header_main"></div>
    <table id="table_section_id_12"><tr rec_id="12"><td>First series</td></tr></table>
    <table id="table_section_id_13"><tr rec_id="14"><td>Other series</td></tr></table>`));
  await new Promise<void>(accept => server.listen(0, '127.0.0.1', accept));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server port');
  const context = await browser.newContext();
  try {
    await context.newPage();
    const origin = `http://127.0.0.1:${address.port}`;
    const sections = await resourceRows(context, origin, { kind: 'section_trend', parent: '1'.repeat(32) });
    const rows = await resourceRows(context, origin, { kind: 'trend', parent: '12', objectId: '1'.repeat(32) });
    expect(sections.map(row => row.id)).toEqual(['12', '13']);
    expect(rows.map(row => row.id)).toEqual(['12']);
  } finally {
    await context.close();
    await new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept()));
  }
});

test('A wrong response container cannot prove an empty tag list', async ({ browser }) => {
  const server = createServer((request, response) => response.end('<div id="main">Unavailable</div>'));
  await new Promise<void>(accept => server.listen(0, '127.0.0.1', accept));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server port');
  const context = await browser.newContext();
  try {
    await context.newPage();
    await expect(resourceRows(context, `http://127.0.0.1:${address.port}`, { kind: 'tag', parent: '1'.repeat(32) })).rejects.toThrow('format');
  } finally {
    await context.close();
    await new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept()));
  }
});

test('Capture shutdown waits for a creation already in flight before releasing ownership', async ({ browser }) => {
  const directory = mkdtempSync(join(tmpdir(), 'capture-drain-'));
  let arrived!: () => void, unblock!: () => void;
  const reading = new Promise<void>(accept => { arrived = accept; });
  const gate = new Promise<void>(accept => { unblock = accept; });
  const server = createServer(async (request, response) => {
    if (request.url === '/edit_maps/') {
      arrived();
      await gate;
      response.end('<table id="table_option"></table>');
    } else if (request.url === '/save_map//') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ map_id: '1'.repeat(32) }));
    } else response.end('<!doctype html><title>Capture shutdown check</title>');
  });
  await new Promise<void>(accept => server.listen(0, '127.0.0.1', accept));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server port');
  const origin = `http://127.0.0.1:${address.port}`;
  const context = await browser.newContext();
  const page = await context.newPage();
  const journal = new RecoveryJournal(directory, { baseURL: origin, project: 'test', admin: 'operator' });
  const stop = await captureResources(context, origin, journal, ['map']);
  try {
    await page.goto(origin);
    const request = page.evaluate(async () => { await fetch('/save_map//', { method: 'POST', body: '{}' }); });
    request.catch(() => {});
    await reading;
    let closed = false;
    const stopping = stop().then(() => { closed = true; });
    // Окно наблюдения проверяет ожидание незавершённого запроса, не скорость сервера.
    await new Promise(accept => setTimeout(accept, 250));
    expect(closed).toBe(false);
    unblock();
    await Promise.all([request, stopping]);
    expect(journal.read().resources.map(item => item.id)).toEqual(['1'.repeat(32)]);
  } finally {
    unblock();
    await context.close();
    await new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept()));
    rmSync(directory, { recursive: true, force: true });
  }
});
