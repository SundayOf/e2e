import { setupCatalogUI } from './catalog-ui.mjs';
import { statusIcon } from './execution-ui.mjs';
import { setupDiagnosticsUI } from './diagnostics-ui.mjs';
import { setupStorageUI } from './storage-ui.mjs';
import { connectionStatus } from './connection-notice.mjs';
import { runTitle, sectionTags } from './run-summary.mjs';

const $ = selector => document.querySelector(selector);
const labels = { passed: 'Пройден', failed: 'Ошибка', timedout: 'Таймаут', interrupted: 'Прерван', running: 'Выполняется', skipped: 'Пропущен', notRun: 'Не запускался' };
const filters = [
  ['all', 'Все', () => true],
  ['passed', 'Успешные', run => run.status === 'passed'],
  ['failed', 'С ошибками', run => ['failed', 'timedout'].includes(run.status)],
  ['interrupted', 'Прерванные', run => run.status === 'interrupted'],
  ['skipped', 'Пропущенные', run => run.status === 'skipped'],
  ['pinned', 'Закреплённые', run => run.pinned],
];
let state;
let filter = 'all';
let pendingAction;
let refreshId = 0;
let snapshot;
let catalogUI;

const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
function syncTheme() {
  const theme = localStorage.getItem('theme');
  const dark = theme === 'dark-mode' || (theme !== 'light-mode' && systemTheme.matches);
  document.documentElement.classList.toggle('dark-mode', dark);
}
syncTheme();
systemTheme.addEventListener('change', syncTheme);
window.addEventListener('storage', syncTheme);
window.addEventListener('pageshow', syncTheme);
window.addEventListener('focus', syncTheme);

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function size(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} ГиБ`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} МиБ`;
  return `${(bytes / 1024).toFixed(1)} КиБ`;
}

function notice(text, error = false) {
  $('#notice').textContent = text;
  $('#notice').className = error ? 'error' : '';
}

async function request(path, data) {
  const zip = data instanceof Blob;
  const options = data === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': zip ? 'application/zip' : 'application/json', 'X-Report-Token': state.token },
    body: zip ? data : JSON.stringify(data),
  };
  const response = await fetch(`/api/${path}`, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Не удалось выполнить запрос.');
  return result;
}

async function refresh() {
  const id = ++refreshId;
  const generation = connectionGeneration;
  const next = await request('state');
  if (id !== refreshId || generation !== connectionGeneration) return;
  applyState(next);
}

function applyState(next) {
  if (state?.token === next.token && Number.isInteger(next.revision) && next.revision < state.revision) return;
  const nextSnapshot = JSON.stringify(next);
  if (nextSnapshot === snapshot) return;
  snapshot = nextSnapshot;
  state = next;
  $('#settings').disabled = false;
  $('#cleanup').disabled = false;
  render();
  catalogUI?.update();
}

function button(text, action, className) {
  const node = element('button', text, className);
  node.addEventListener('click', async () => {
    node.disabled = true;
    try { await action(); }
    catch (error) { notice(error.message, true); }
    finally { node.disabled = false; }
  });
  return node;
}

function render() {
  if (!state) return;
  const focused = document.activeElement?.dataset.focus;
  $('#filters').replaceChildren(...filters.map(([key, title, matches]) => {
    const node = button(title, () => { filter = key; render(); }, key === filter ? 'active' : '');
    node.setAttribute('aria-pressed', String(key === filter));
    node.dataset.focus = `filter-${key}`;
    node.append(element('span', state.runs.filter(matches).length, 'count'));
    return node;
  }));
  const query = $('#search').value.trim().toLowerCase();
  const matches = filters.find(([key]) => key === filter)[2];
  const visible = state.runs.filter(run => matches(run) && `${runTitle(run)} ${run.id} ${(run.sections || []).join(' ')} ${(run.selection || []).join(' ')} ${run.revision || ''}`.toLowerCase().includes(query));
  const expanded = new Set([...document.querySelectorAll('.run details[open]')].map(node => node.closest('.run').dataset.id));
  $('#runs').replaceChildren(...visible.map(runCard));
  for (const card of document.querySelectorAll('.run')) if (expanded.has(card.dataset.id)) card.querySelector('details').open = true;
  if (!visible.length) $('#runs').append(element('div', 'Прогоны не найдены', 'empty'));
  if (focused) {
    const target = [...document.querySelectorAll('[data-focus]')].find(node => node.dataset.focus === focused);
    (target || $('#search')).focus({ preventScroll: true });
  }
}

function runCard(run) {
  const card = element('article', undefined, 'run');
  card.dataset.id = run.id;
  const header = element('div', undefined, 'run-header');
  const icon = statusIcon(element, run.status);
  icon.title = labels[run.status] || run.status;
  const main = element('div', undefined, 'run-main');
  const title = runTitle(run);
  const finished = run.status !== 'running';
  const diagnostics = finished && (run.artifacts?.length || run.artifactArchiveUrl);
  const expand = !run.reportUrl && diagnostics;
  const name = element(run.reportUrl ? 'a' : expand ? 'button' : 'span', title, expand ? 'run-title result-link' : 'run-title');
  if (run.reportUrl) name.href = run.reportUrl;
  name.dataset.focus = `${run.id}-open`;
  const meta = element('div', undefined, 'run-meta');
  for (const text of [new Date(run.started).toLocaleString('ru-RU'), labels[run.status] || run.status, run.total === undefined ? null : `Тестов: ${run.total}`, run.bytes == null ? 'Размер не рассчитан' : size(run.bytes)]) {
    if (text) meta.append(element('span', text));
  }
  if (run.pinned) meta.append(element('span', 'Закреплён', 'pinned'));
  if (!run.reportUrl && run.status !== 'running') {
    const unavailable = element('span', 'HTML-отчёт не сформирован', 'report-unavailable');
    unavailable.title = run.status === 'interrupted' ? 'Запуск прерван до формирования HTML-отчёта.' : 'Готовый HTML-отчёт отсутствует.';
    meta.append(unavailable);
  }
  const heading = element('div', undefined, 'run-heading');
  heading.append(name, sectionTags(element, run.sections));
  main.append(heading, meta);
  const actions = element('div', undefined, 'run-actions');
  if (run.failedTraceArchiveUrl || run.reportArchiveUrl) {
    const download = button('Скачать отчёт', () => {
      const choices = $('#report-download-options');
      choices.replaceChildren();
      for (const [label, url, suffix] of [
        ['Только трейсы ошибок', run.failedTraceArchiveUrl, 'failed-traces'],
        ['Полный HTML-отчёт', run.reportArchiveUrl, 'report'],
      ]) {
        if (!url) continue;
        const link = element('a', label);
        link.href = url;
        link.download = `${run.id}-${suffix}.zip`;
        choices.append(link);
      }
      $('#report-download').showModal();
    });
    download.dataset.focus = `${run.id}-download`;
    actions.append(download);
  }
  const pin = button(run.pinned ? 'Открепить' : 'Закрепить', async () => {
    await request('pin', { id: run.id, pinned: !run.pinned });
    await refresh();
  });
  pin.dataset.focus = `${run.id}-pin`;
  actions.append(pin);
  const remove = button('Удалить', () => confirmDeletion([run], () => request('delete', { ids: [run.id] })));
  remove.dataset.focus = `${run.id}-delete`;
  remove.disabled = run.pinned || run.status === 'running';
  if (remove.disabled) remove.title = run.pinned ? 'Сначала открепите прогон' : 'Прогон ещё выполняется';
  actions.append(remove);
  header.append(icon, main, actions);
  const details = element('details');
  const summary = element('summary', diagnostics && !run.reportUrl ? 'Диагностика' : 'Сведения');
  if (expand) name.addEventListener('click', () => { details.open = true; });
  summary.dataset.focus = `${run.id}-details`;
  details.append(summary);
  const content = element('div', undefined, 'details-body');
  content.append(element('code', run.id));
  if (run.revision) content.append(element('p', `Версия: ${run.revision}`));
  if (run.archiveError) content.append(element('p', `Архивирование: ${run.archiveError}`, 'failed'));
  if (run.unreadable) content.append(element('p', 'Часть файлов недоступна. Автоочистка этот прогон не удалит.', 'failed'));
  if (diagnostics) {
    const section = element('section', undefined, 'run-diagnostics');
    section.append(element('strong', 'Файлы запуска'));
    if (run.artifactArchiveUrl) {
      const archive = element('a', 'Скачать все файлы');
      archive.href = run.artifactArchiveUrl;
      archive.download = `${run.id}-artifacts.zip`;
      archive.dataset.focus = `${run.id}-artifacts`;
      section.append(archive);
    }
    const list = element('ul');
    for (const file of run.artifacts || []) {
      const row = element('li', undefined, 'diagnostic-file');
      row.append(element('span', `${file.name} (${size(file.bytes)})`, 'diagnostic-name'));
      if (file.traceUrl) {
        const trace = element('a', 'Открыть trace');
        trace.href = file.traceUrl;
        trace.target = '_blank';
        trace.rel = 'noopener';
        trace.dataset.focus = `${run.id}-trace-${file.name}`;
        row.append(trace);
      }
      const download = element('a', 'Скачать');
      download.href = file.url;
      download.download = file.name.split('/').at(-1);
      download.dataset.focus = `${run.id}-artifact-${file.name}`;
      row.append(download);
      list.append(row);
    }
    section.append(list);
    content.append(section);
  }
  if (finished && run.downloads.length) {
    content.append(element('strong', 'Сохранённые файлы'));
    const list = element('ul');
    for (const file of run.downloads) {
      const link = element('a', `${file.name} (${size(file.bytes)})`);
      link.href = file.url;
      link.dataset.focus = `${run.id}-file-${file.name}`;
      link.download = file.name.split('/').at(-1);
      const row = element('li');
      row.append(link);
      list.append(row);
    }
    content.append(list);
  }
  details.append(content);
  card.append(header, details);
  return card;
}

function confirmDeletion(runs, action, text) {
  $('#confirm-title').textContent = runs.length === 1 ? 'Удалить прогон?' : `Удалить прогоны: ${runs.length}?`;
  $('#confirm-text').textContent = text || `Будут удалены отчёты и файлы этих прогонов${runs.some(run => run.bytes == null || run.unreadable) ? '. Размер не рассчитан полностью.' : `: ${size(runs.reduce((sum, run) => sum + run.bytes, 0))}.`}`;
  $('#confirm-list').replaceChildren(...runs.map(run => element('li', `${new Date(run.started).toLocaleString('ru-RU')} · ${runTitle(run)}`)));
  $('#confirm-dialog .form-error').textContent = '';
  pendingAction = action;
  $('#confirm-dialog').showModal();
}

$('#search').addEventListener('input', () => render());
$('#refresh').addEventListener('click', () => refresh().catch(error => notice(error.message, true)));
for (const close of document.querySelectorAll('dialog .close, dialog .cancel')) close.addEventListener('click', () => close.closest('dialog').close());

$('#settings').addEventListener('click', () => {
  const form = $('#settings-form');
  for (const [key, value] of Object.entries(state.settings)) {
    if (key === 'maxBytes') form.elements.maxGiB.value = (value / 1024 ** 3).toFixed(2);
    else if (typeof value === 'boolean') form.elements[key].checked = value;
    else form.elements[key].value = value;
  }
  form.querySelector('.form-error').textContent = '';
  $('#settings-dialog').showModal();
});

$('#settings-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const values = {};
  for (const [key, value] of Object.entries(state.settings)) {
    if (key === 'maxBytes') values[key] = Math.round(Number(form.elements.maxGiB.value) * 1024 ** 3);
    else if (typeof value === 'boolean') values[key] = form.elements[key].checked;
    else values[key] = Number(form.elements[key].value);
  }
  const save = form.querySelector('[type=submit]');
  save.disabled = true;
  try {
    await request('settings', values);
    await refresh();
    $('#settings-dialog').close();
    notice('Настройки сохранены.');
  } catch (error) { form.querySelector('.form-error').textContent = error.message; }
  finally { save.disabled = false; }
});

$('#cleanup').addEventListener('click', async () => {
  try {
    const plan = await request('cleanup-preview', {});
    if (!plan.candidates.length) {
      notice(plan.overBudget ? 'Лимит занят защищёнными прогонами. Открепите ненужные отчёты или измените настройки.' : 'По текущим настройкам удалять нечего.');
      return;
    }
    confirmDeletion(plan.candidates, () => request('cleanup', { token: plan.token }), `Будет освобождено ${size(plan.freedBytes)}. Закреплённые прогоны сохранятся.`);
  } catch (error) { notice(error.message, true); }
});

$('#confirm-action').addEventListener('click', async event => {
  event.currentTarget.disabled = true;
  try {
    await pendingAction();
    $('#confirm-dialog').close();
    await refresh();
    notice('Удалено.');
  } catch (error) { $('#confirm-dialog .form-error').textContent = error.message; }
  finally { $('#confirm-action').disabled = false; }
});

let socket;
let reconnectTimer;
let reconnectDelay = 500;
let disposed = false;
let connectionGeneration = 0;

async function connect() {
  if (disposed) return;
  const generation = ++connectionGeneration;
  try {
    const data = await request('bootstrap');
    if (disposed || generation !== connectionGeneration) return;
    applyState(data.state);
    if (!catalogUI) catalogUI = setupCatalogUI({ request, notice, getHistory: () => state, element, button, bootstrap: data });
    else { catalogUI.setRunner(data.runner, true); await catalogUI.setDocuments(data); }
    if (disposed || generation !== connectionGeneration) return;
    const url = new URL('/api/updates', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    for (const [role, version] of Object.entries(catalogUI.versions())) url.searchParams.set(role, version);
    const client = new WebSocket(url, ['report-updates', state.token]);
    socket = client;
    client.onopen = () => {
      if (socket !== client || disposed) return;
      reconnectDelay = 500;
      catalogUI.setConnected(true);
      connectionStatus('main', true);
    };
    client.onmessage = event => {
      if (socket !== client || disposed) return;
      try {
        const { type, data } = JSON.parse(event.data);
        if (type === 'snapshot') { applyState(data.state); catalogUI.setRunner(data.runner); }
        else if (type === 'state') applyState(data);
        else if (type === 'runner') catalogUI.setRunner(data);
        else if (type === 'documentation') catalogUI.setDocuments(data).catch(error => notice(error.message, true));
        else if (type === 'documentation-error') catalogUI.setCatalogError(data.message);
        else if (type === 'error') notice(data.message, true);
      } catch (error) { notice(error.message, true); }
    };
    client.onclose = () => { if (socket === client) { socket = null; retry(); } };
    client.onerror = () => { if (socket === client) client.close(); };
  } catch { if (generation === connectionGeneration) retry(); }
}

function retry() {
  if (disposed || reconnectTimer) return;
  catalogUI?.setConnected(false);
  connectionStatus('main', false);
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 10_000);
}

window.addEventListener('pagehide', () => {
  disposed = true;
  connectionGeneration++;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const previous = socket;
  socket = null;
  previous?.close();
});
window.addEventListener('pageshow', event => {
  if (event.persisted) { disposed = false; connect(); }
});
setupDiagnosticsUI({ element, button, notice, importReport: async file => {
  if (!state) await refresh();
  return request('diagnostics/report', file);
} });

$('#report-download').addEventListener('click', event => {
  const dialog = event.currentTarget;
  if (event.target !== dialog) return;
  const bounds = dialog.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
});
setupStorageUI();
connect();
