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
let downloadSource;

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
  const dateFrom = $('#report-date-from').value;
  const dateTo = $('#report-date-to').value;
  const visible = state.runs.filter(run => {
    const date = new Date(run.started).toLocaleDateString('sv-SE');
    return matches(run) && (!dateFrom || date >= dateFrom) && (!dateTo || date <= dateTo) &&
      `${runTitle(run)} ${run.id} ${new Date(run.started).toLocaleDateString('ru-RU')} ${(run.sections || []).join(' ')} ${(run.selection || []).join(' ')} ${run.revision || ''}`.toLowerCase().includes(query);
  });
  const expanded = new Set([...document.querySelectorAll('.run > details[open]')].map(node => node.closest('.run').dataset.id));
  const expandedTags = new Set([...document.querySelectorAll('.run-tags-toggle[aria-expanded="true"]')].map(node => node.closest('.run').dataset.id));
  const days = new Map();
  for (const run of visible) {
    const date = new Date(run.started).toLocaleDateString('ru-RU');
    if (!days.has(date)) {
      const group = element('section', undefined, 'run-day');
      const started = new Date(run.started);
      const heading = element('h2', `${started.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })} ${started.getFullYear()}`, 'run-date');
      heading.id = `run-date-${days.size}`;
      group.setAttribute('aria-labelledby', heading.id);
      group.append(heading);
      days.set(date, group);
    }
    days.get(date).append(runCard(run));
  }
  $('#runs').replaceChildren(...days.values());
  for (const card of document.querySelectorAll('.run')) if (expanded.has(card.dataset.id)) card.querySelector('details').open = true;
  for (const toggle of document.querySelectorAll('.run-tags-toggle')) if (expandedTags.has(toggle.closest('.run').dataset.id)) toggle.click();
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
  const problemTests = finished ? (run.tests || []).filter(test => ['failed', 'timedout', 'interrupted'].includes(test.status)) : [];
  const diagnostics = finished && (['failed', 'timedout', 'interrupted'].includes(run.status) || !run.reportUrl && (run.artifacts?.length || run.artifactArchiveUrl));
  const expand = !run.reportUrl && diagnostics;
  const name = element(run.reportUrl ? 'a' : expand ? 'button' : 'span', title, expand ? 'run-title result-link' : 'run-title');
  if (run.reportUrl) name.href = run.reportUrl;
  name.dataset.focus = `${run.id}-open`;
  const meta = element('div', undefined, 'run-meta');
  for (const text of [new Date(run.started).toLocaleTimeString('ru-RU'), labels[run.status] || run.status, run.total === undefined ? null : `Тестов: ${run.total}`, run.bytes == null ? 'Размер не рассчитан' : size(run.bytes)]) {
    if (text) meta.append(element('span', text));
  }
  if (run.pinned) meta.append(element('span', 'Закреплён', 'pinned'));
  if (!run.reportUrl && run.status !== 'running') {
    const unavailable = element('span', 'HTML-отчёт не сформирован', 'report-unavailable');
    unavailable.title = run.status === 'interrupted' ? 'Запуск прерван до формирования HTML-отчёта.' : 'Готовый HTML-отчёт отсутствует.';
    meta.append(unavailable);
  }
  const heading = element('div', undefined, 'run-heading');
  heading.append(name);
  main.append(heading, meta);
  const tags = sectionTags(element, run.sections);
  tags.classList.add('run-card-sections');
  if ((run.sections || []).length > 6) {
    const extra = [...tags.children].slice(3);
    extra.forEach(tag => { tag.hidden = true; });
    const toggle = element('button', `Ещё ${extra.length}`, 'run-tags-toggle');
    toggle.type = 'button';
    toggle.dataset.focus = `${run.id}-tags`;
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-controls', `sections-${run.id}`);
    tags.id = `sections-${run.id}`;
    toggle.addEventListener('click', () => {
      const open = toggle.getAttribute('aria-expanded') !== 'true';
      extra.forEach(tag => { tag.hidden = !open; });
      toggle.setAttribute('aria-expanded', String(open));
      toggle.textContent = open ? 'Свернуть' : `Ещё ${extra.length}`;
    });
    tags.append(toggle);
  }
  main.append(tags);
  const actions = element('div', undefined, 'run-actions');
  const archives = [
    ['Только трейсы', run.failedTraceArchiveUrl, 'failed-traces', 'ZIP с трейсами упавших и прерванных попыток.'],
    ['Архив', run.reportArchiveUrl || run.rawArchiveUrl, run.reportArchiveUrl ? 'report' : 'archive', run.reportArchiveUrl
      ? 'HTML-отчёт со скриншотами, трейсами и другими вложениями.'
      : 'Все оставшиеся артефакты запуска: записи, кадры экрана и ресурсы.'],
  ].filter(([, url], index) => !(index === 0 && run.status === 'passed') && (url || index === 0 && run.rawArchiveUrl));
  if (archives.length > 1) {
    const download = element('button', 'Скачать', 'run-download');
    const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    arrow.setAttribute('viewBox', '0 0 16 16');
    arrow.setAttribute('aria-hidden', 'true');
    arrow.innerHTML = '<path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5"/>';
    download.append(arrow);
    download.type = 'button';
    download.setAttribute('aria-label', 'Скачать отчёт');
    download.popoverTargetElement = $('#report-download');
    download.setAttribute('aria-haspopup', 'menu');
    download.setAttribute('aria-expanded', 'false');
    download.setAttribute('aria-controls', 'report-download');
    download.addEventListener('click', () => {
      downloadSource?.setAttribute('aria-expanded', 'false');
      downloadSource = download;
      const choices = $('#report-download-options');
      choices.replaceChildren();
      for (const [label, url, suffix, description] of archives) {
        const link = element('a');
        link.append(element('strong', label), element('span', description));
        link.setAttribute('aria-label', label);
        link.setAttribute('role', 'menuitem');
        if (url) {
          link.href = url;
          link.download = `${run.id}-${suffix}.zip`;
        } else {
          link.setAttribute('aria-disabled', 'true');
          link.tabIndex = -1;
        }
        choices.append(link);
      }
    });
    download.addEventListener('keydown', event => {
      if (event.key !== 'ArrowDown') return;
      event.preventDefault();
      if (!$('#report-download').matches(':popover-open')) download.click();
      $('#report-download-options a:not([aria-disabled="true"])')?.focus();
    });
    download.dataset.focus = `${run.id}-download`;
    actions.append(download);
  } else if (archives.length) {
    const [, url, suffix] = archives[0];
    const download = element('a', 'Скачать', 'run-download');
    download.href = url;
    download.download = `${run.id}-${suffix}.zip`;
    download.dataset.focus = `${run.id}-download`;
    actions.append(download);
  }
  const pin = button(run.pinned ? 'Открепить' : 'Закрепить', async () => {
    await request('pin', { id: run.id, pinned: !run.pinned });
    await refresh();
  });
  pin.dataset.focus = `${run.id}-pin`;
  pin.classList.add('run-pin');
  actions.append(pin);
  const remove = button('Удалить', () => confirmDeletion([run], () => request('delete', { ids: [run.id] })));
  remove.dataset.focus = `${run.id}-delete`;
  remove.classList.add('run-delete');
  remove.disabled = run.pinned || run.status === 'running';
  if (remove.disabled) remove.title = run.pinned ? 'Сначала открепите прогон' : 'Прогон ещё выполняется';
  actions.append(remove);
  header.append(icon, main, actions);
  const details = element('details');
  const summary = element('summary', diagnostics ? 'Диагностика' : 'Сведения');
  if (expand) name.addEventListener('click', () => { details.open = true; });
  summary.dataset.focus = `${run.id}-details`;
  details.append(summary);
  const content = element('div', undefined, 'details-body');
  const properties = element('div', undefined, 'run-properties');
  if (run.revision) {
    const revision = element('span', 'Версия ');
    revision.append(element('code', run.revision));
    properties.append(revision);
  }
  const identifier = element('span', 'Запуск ');
  identifier.append(element('code', run.id));
  properties.append(identifier);
  content.append(properties);
  if (run.archiveError) content.append(element('p', `Архивирование: ${run.archiveError}`, 'failed'));
  if (run.unreadable) content.append(element('p', 'Часть файлов недоступна. Автоочистка этот прогон не удалит.', 'failed'));
  if (diagnostics) {
    if (problemTests.length) {
      content.append(diagnosticTests(run, problemTests.map(test => {
        const traces = [];
        const paths = test.failedTraces || (test.attachments || []).filter(file => file.name === 'trace').map(file => ({ path: file.path, retry: test.retry || 0 }));
        for (const saved of paths) {
          const { path, retry, recovered } = saved;
          const file = (run.artifacts || []).find(file => `results/${file.name}` === path && file.traceUrl);
          if (file) traces.push({ url: file.url, viewerUrl: file.traceUrl, retry, recovered });
        }
        return { ...test, traces, recoverable: [] };
      })));
    }
    if (!run.reportUrl && !problemTests.length) {
      const section = element('section', undefined, 'run-diagnostics');
      section.append(element('strong', 'Файлы запуска'));
      if (run.artifactArchiveUrl && !run.rawArchiveUrl) {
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
          const trace = traceLink(file.url, 'Открыть trace');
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
      if (list.children.length || run.artifactArchiveUrl) content.append(section);
    }
  }
  if (run.diagnosticsUrl) {
    let loading = false;
    let loaded = false;
    details.addEventListener('toggle', async () => {
      if (!details.open || loading || loaded) return;
      loading = true;
      try {
        const response = await fetch(run.diagnosticsUrl);
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Не удалось прочитать диагностику.');
        const table = diagnosticTests(run, data.tests);
        const previous = content.querySelector('.diagnostic-tests');
        if (previous) previous.replaceWith(table); else content.append(table);
        loaded = true;
      } catch (error) { notice(error.message, true); }
      finally { loading = false; }
    });
  }
  if (!run.reportUrl && finished && run.downloads.length) {
    content.append(element('strong', 'Сохранённые файлы'));
    const list = element('ul');
    list.className = 'saved-files';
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

function traceLink(url, text) {
  const link = element('a', text);
  link.href = `/trace/index.html?trace=${encodeURIComponent(url)}`;
  link.target = '_blank';
  link.rel = 'noopener';
  return link;
}

function diagnosticTests(run, tests) {
  const table = element('div', undefined, 'diagnostic-tests');
  for (const test of tests) {
    const row = element('div', undefined, 'diagnostic-test');
    const recovered = test.traces.some(trace => trace.recovered);
    const recovery = element('div', undefined, 'diagnostic-test-recovery');
    const tools = element('div', undefined, 'diagnostic-test-tools');
    row.append(element('span', test.title, 'diagnostic-test-name'), tools);
    tools.append(element('span', recovered ? 'Частично восстановлен' : labels[test.status] || test.status, `diagnostic-test-status ${test.status}`), recovery);
    const controls = element('div', undefined, 'diagnostic-test-actions');
    for (const trace of test.traces) {
      const suffix = test.traces.length > 1 ? ` · попытка ${trace.retry + 1}` : '';
      if (suffix) controls.append(element('span', `Попытка ${trace.retry + 1}`, 'diagnostic-attempt'));
      const download = element('a', 'Скачать');
      download.setAttribute('aria-label', `Скачать${suffix}`);
      download.href = trace.url;
      download.download = 'trace.zip';
      const open = traceLink(trace.url, 'Открыть');
      open.setAttribute('aria-label', `Открыть${suffix}`);
      if (trace.viewerUrl) open.href = trace.viewerUrl;
      const pair = element('div', undefined, 'diagnostic-trace-actions');
      pair.append(open, download);
      controls.append(pair);
    }
    for (const retry of test.recoverable) {
      const label = test.recoverable.length > 1 ? `Восстановить · попытка ${retry + 1}` : 'Восстановить';
      const recover = button(label, async () => {
        recover.textContent = 'Восстановление…';
        try {
          await request('recover-trace', { id: run.id, testId: test.id, retry });
          await refresh();
        } finally { recover.textContent = label; }
      }, 'recover-trace');
      recovery.append(recover);
    }
    if (!controls.children.length) {
      const pair = element('div', undefined, 'diagnostic-trace-actions');
      for (const text of ['Открыть', 'Скачать']) {
        const unavailable = element('button', text);
        unavailable.type = 'button';
        unavailable.disabled = true;
        unavailable.title = 'Трейс не сохранился';
        pair.append(unavailable);
      }
      controls.append(pair);
    }
    tools.append(controls);
    table.append(row);
  }
  return table;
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
$('#report-date-from').addEventListener('input', () => render());
$('#report-date-to').addEventListener('input', () => render());
const downloadMenu = $('#report-download');
downloadMenu.addEventListener('toggle', event => {
  const open = event.newState === 'open';
  downloadSource?.setAttribute('aria-expanded', String(open));
  if (!open || !downloadSource?.isConnected) return;
  const source = downloadSource.getBoundingClientRect();
  const menu = downloadMenu.getBoundingClientRect();
  downloadMenu.style.left = `${Math.max(12, Math.min(source.right - menu.width, innerWidth - menu.width - 12))}px`;
  downloadMenu.style.top = `${Math.max(12, Math.min(source.bottom + 6, innerHeight - menu.height - 12))}px`;
});
downloadMenu.addEventListener('click', event => {
  const link = event.target.closest('a');
  if (!link) return;
  if (link.getAttribute('aria-disabled') === 'true') event.preventDefault();
  else downloadMenu.hidePopover();
});
downloadMenu.addEventListener('keydown', event => {
  const links = [...downloadMenu.querySelectorAll('a:not([aria-disabled="true"])')];
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const index = links.indexOf(document.activeElement);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? links.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + links.length) % links.length;
  links[next]?.focus();
});
window.addEventListener('resize', () => { if (downloadMenu.matches(':popover-open')) downloadMenu.hidePopover(); });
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

setupStorageUI();
connect();
