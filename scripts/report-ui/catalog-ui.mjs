import { displayCommand, testArguments } from './run-command.mjs';
import { setupExecutionUI } from './execution-ui.mjs';

const $ = selector => document.querySelector(selector);
const stages = { setup: 'подготовка', action: 'проверка', cleanup: 'очистка' };
const needsAdmin = test => test.requirements.permissions.includes('administrator') || test.requirements.adminStages.length > 0;

export function setupCatalogUI({ request, notice, getHistory, element, button, bootstrap }) {
  const execution = setupExecutionUI({ element, getHistory });
  const cached = new Map();
  for (const [role, data] of Object.entries(bootstrap.catalogs)) cached.set(role, { data, etag: `"${data.version}"` });
  let catalogError = bootstrap.catalogError || '';
  let waitingForCatalog = !!catalogError || !cached.size;
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem('launch-options')); } catch { /* Storage may be unavailable. */ }
  const selected = new Set(Array.isArray(saved?.ids) ? saved.ids.filter(id => typeof id === 'string' && /^case-\d{4}$/.test(id)) : []);
  if (['user', 'admin'].includes(saved?.role)) $('#launch-role').value = saved.role;
  if (typeof saved?.headed === 'boolean') $('#launch-headed').checked = saved.headed;
  if (Number.isSafeInteger(saved?.workers) && saved.workers > 0) $('#launch-workers').value = saved.workers;
  if (typeof saved?.query === 'string') $('#case-search').value = saved.query;
  let filtersRestored = false;
  const views = Object.fromEntries(['launch', 'documentation'].map(name => [name, {
    name, data: null, loading: false, error: false, requested: false, sequence: 0, nodes: new Map(), groups: new Map(),
  }]));
  let runner = bootstrap.runner;
  let launching = false;
  let stopping = false;
  let connected = false;

  async function getCatalog(role, force) {
    let entry = cached.get(role);
    if (!entry) { entry = {}; cached.set(role, entry); }
    if (entry.pending) return entry.pending;
    if (entry.data && !force) return entry.data;
    entry.pending = (async () => {
      const response = await fetch(`/api/catalog?${new URLSearchParams({ role })}`, {
        headers: entry.etag ? { 'If-None-Match': entry.etag } : {},
      });
      if (response.status === 304 && entry.data) return entry.data;
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Не удалось обновить каталог.');
      entry.etag = response.headers.get('etag');
      entry.data = data;
      return data;
    })();
    try { return await entry.pending; }
    finally { entry.pending = null; }
  }

  const executionOptions = () => ({ headed: $('#launch-headed').checked, workers: Number($('#launch-workers').value) });
  function saveLaunch() {
    try {
      sessionStorage.setItem('launch-options', JSON.stringify({ ids: [...selected], role: $('#launch-role').value,
        ...executionOptions(), query: $('#case-search').value,
        filters: Object.fromEntries(['section', 'purpose', 'permission'].map(key => [key, $(`#launch-${key}`).value])) }));
    } catch { /* The launcher also works without storage. */ }
  }
  const casesToRun = () => views.launch.data?.cases.filter(test => selected.has(test.id)) || [];
  const caseSearch = test => [test.id, test.title, test.file, test.description, test.cleanup,
    ...test.conditions.flatMap(row => [row.condition, row.expected]), test.preparation];

  function setOptions(select, entries, fallback) {
    const previous = select.options.length ? select.value : fallback;
    select.replaceChildren(...entries.map(([key, label]) => new Option(label, key)));
    select.value = entries.some(([key]) => key === previous) ? previous : fallback;
  }

  function fillFilters(view) {
    const { cases, sections, purposes, permissions } = view.data;
    const sectionKeys = new Set(cases.map(test => test.section));
    const rightKeys = new Set(cases.flatMap(test => [...test.requirements.permissions, ...test.access.forbids,
      ...(needsAdmin(test) ? ['administrator'] : [])]));
    setOptions($(`#${view.name}-section`), [['', 'Все разделы'], ...Object.entries(sections).filter(([key]) => sectionKeys.has(key))], '');
    setOptions($(`#${view.name}-purpose`), [['', 'Все'], ...Object.entries(purposes)], '');
    setOptions($(`#${view.name}-permission`), [['', 'Все'], ...Object.entries(permissions).filter(([key]) => rightKeys.has(key))], '');
    if (view.name === 'launch' && !filtersRestored) {
      filtersRestored = true;
      for (const key of ['section', 'purpose', 'permission']) {
        const select = $(`#launch-${key}`);
        if ([...select.options].some(option => option.value === saved?.filters?.[key])) select.value = saved.filters[key];
      }
    }
  }

  function permissionTags(parent, title, values, labels) {
    if (!values?.length) return;
    const section = element('section');
    section.append(element('h3', title));
    const list = element('div', undefined, 'permission-tags');
    list.setAttribute('role', 'list');
    list.setAttribute('aria-label', title);
    for (const value of values) {
      const tag = element('span', labels[value], `permission-tag permission-${value === 'administrator' ? 'admin' : 'required'}`);
      tag.setAttribute('role', 'listitem');
      list.append(tag);
    }
    section.append(list);
    parent.append(section);
  }

  function documentCard(test, data) {
    const card = element('details', undefined, 'documentation-case');
    card.dataset.id = test.id;
    const summary = element('summary');
    const heading = element('div', undefined, 'documentation-case-heading');
    heading.append(element('strong', test.title));
    summary.append(heading, element('div', test.description, 'documentation-description'),
      element('span', data.purposes[test.purposes[0]], `case-kind case-kind-${test.purposes[0]}`));
    const body = element('div', undefined, 'documentation-case-body');
    const requires = [...test.requirements.permissions];
    const labels = { ...data.permissions };
    if (test.requirements.adminStages.length && !requires.includes('administrator')) {
      requires.push('administrator');
      if (test.requirements.adminStages.length < 3) labels.administrator += `: ${test.requirements.adminStages.map(stage => stages[stage]).join(', ')}`;
    }
    permissionTags(body, 'Необходимый доступ', requires.includes('administrator') ? ['administrator'] : requires, labels);
    const conditions = element('section', undefined, 'case-conditions');
    conditions.append(element('h3', 'Условия теста'));
    const table = element('table', undefined, 'conditions-table');
    const head = element('thead');
    const columns = element('tr');
    for (const title of ['Условие', 'Ожидаемый результат']) {
      const cell = element('th', title);
      cell.scope = 'col';
      columns.append(cell);
    }
    head.append(columns);
    const rows = element('tbody');
    for (const row of test.conditions) {
      const cells = element('tr');
      cells.append(element('td', row.condition), element('td', row.expected));
      rows.append(cells);
    }
    table.append(head, rows);
    conditions.append(table);
    body.append(conditions);
    const cleanup = element('section', undefined, 'case-preparation');
    for (const [title, text] of [['Подготовка', test.preparation], ['Очистка', test.cleanup]]) {
      const column = element('section');
      column.append(element('h3', title), element('p', text));
      cleanup.append(column);
    }
    body.append(cleanup);
    body.append(element('div', `${test.id} · ${test.location}`, 'case-file'));
    body.append(element('pre', displayCommand(testArguments([test])), 'documentation-command'));
    body.append(button('Выбрать для запуска', async () => {
      $('#case-search').value = '';
      await load(views.launch);
      const choice = views.launch.data?.cases.find(item => item.id === test.id);
      if (views.launch.error || !choice) throw new Error('Кейс изменился. Обновите каталог.');
      $('#launch-section').value = choice.section;
      $('#launch-purpose').value = choice.changesAccess ? (choice.purposes.includes('permissions') ? 'permissions' : '') : choice.purposes[0];
      $('#launch-permission').value = '';
      selected.clear();
      selected.add(test.id);
      apply(views.launch);
      execution.show('selection');
      await showView('launch');
    }));
    card.append(summary, body);
    return card;
  }

  function build(view, data) {
    const oldOpen = new Set([...view.nodes].filter(([, node]) => node.open).map(([id]) => id));
    view.nodes.clear();
    view.groups.clear();
    view.search = new Map(data.cases.map(test => [test.id, [...caseSearch(test), data.sections[test.section],
      ...test.purposes.map(key => data.purposes[key]), ...test.requirements.permissions.map(key => data.permissions[key]),
      ...(needsAdmin(test) ? [data.permissions.administrator] : [])].join(' ').toLowerCase()]));
    const target = view.name === 'launch' ? $('#case-list') : $('#documentation');
    target.replaceChildren();
    for (const [section, label] of Object.entries(data.sections)) {
      const tests = data.cases.filter(test => test.section === section);
      if (!tests.length) continue;
      const group = element('section', undefined, view.name === 'launch' ? 'case-group' : 'documentation-group');
      const count = element('span', '', 'count');
      let toggle;
      let navigation;
      if (view.name === 'launch') {
        const header = element('label', undefined, 'case-group-header');
        toggle = document.createElement('input');
        toggle.type = 'checkbox';
        toggle.addEventListener('change', () => {
          for (const test of tests.filter(test => !view.nodes.get(test.id).hidden)) toggle.checked ? selected.add(test.id) : selected.delete(test.id);
          apply(view);
        });
        header.append(toggle, element('strong', label), count);
        group.append(header);
      } else {
        const heading = element('h2', label);
        heading.append(count);
        group.append(heading);
        navigation = button(label, () => {
          $(`#${view.name}-section`).value = section;
          apply(view);
        });
        navigation.append(element('span', '', 'count'));
      }
      for (const test of tests) {
        let node;
        if (view.name === 'documentation') { node = documentCard(test, data); node.open = oldOpen.has(test.id); }
        else {
          node = element('label', undefined, 'case-row');
          const check = document.createElement('input');
          check.type = 'checkbox';
          check.setAttribute('aria-label', test.title);
          check.addEventListener('change', () => { check.checked ? selected.add(test.id) : selected.delete(test.id); apply(view); });
          const title = element('span', test.title);
          node.append(check, title);
        }
        group.append(node);
        view.nodes.set(test.id, node);
      }
      target.append(group);
      view.groups.set(section, { node: group, tests, count, toggle, navigation });
    }
    view.empty = element('p', 'Проверки не найдены', 'hint');
    target.append(view.empty);
    if (view.name === 'documentation') {
      const all = button('Все разделы', () => { $('#documentation-section').value = ''; apply(view); });
      view.allNavigation = all;
      $('#documentation-nav').replaceChildren(all, ...[...view.groups.values()].map(group => group.navigation));
    }
  }

  function matches(view, test, ignoreSection = false) {
    const prefix = view.name;
    const section = $(`#${prefix}-section`).value;
    const purpose = $(`#${prefix}-purpose`).value;
    const permission = $(`#${prefix}-permission`).value;
    const query = $(prefix === 'launch' ? '#case-search' : '#documentation-search').value.trim().toLowerCase();
    return (ignoreSection || !section || test.section === section)
      && (!purpose || test.purposes.includes(purpose))
      && (purpose !== 'functional' || !test.changesAccess)
      && (!permission || test.requirements.permissions.includes(permission) || test.access.forbids.includes(permission)
        || (permission === 'administrator' && needsAdmin(test)))
      && (!query || view.search.get(test.id).includes(query));
  }

  function apply(view) {
    if (!view.data) { update(); return; }
    let visible = 0;
    for (const test of view.data.cases) {
      const node = view.nodes.get(test.id);
      node.hidden = !matches(view, test);
      if (!node.hidden) visible++;
      if (view.name === 'launch') node.querySelector('input').checked = selected.has(test.id);
    }
    for (const group of view.groups.values()) {
      const tests = group.tests.filter(test => !view.nodes.get(test.id).hidden);
      group.node.hidden = !tests.length;
      group.count.textContent = tests.length;
      if (group.toggle) {
        const count = tests.filter(test => selected.has(test.id)).length;
        group.toggle.checked = tests.length > 0 && count === tests.length;
        group.toggle.indeterminate = count > 0 && count < tests.length;
      }
      if (group.navigation) {
        const count = group.tests.filter(test => matches(view, test, true)).length;
        group.navigation.hidden = !count;
        group.navigation.querySelector('.count').textContent = count;
        const active = $('#documentation-section').value === group.tests[0].section;
        group.navigation.classList.toggle('active', active);
        group.navigation.setAttribute('aria-pressed', String(active));
      }
    }
    if (view.allNavigation) {
      const active = !$('#documentation-section').value;
      view.allNavigation.classList.toggle('active', active);
      view.allNavigation.setAttribute('aria-pressed', String(active));
    }
    view.empty.hidden = visible > 0;
    view.visible = visible;
    if (view.name === 'launch') saveLaunch();
    update();
  }

  async function load(view, force = false) {
    const sequence = ++view.sequence;
    view.requested = true;
    view.loading = true;
    view.error = false;
    if (waitingForCatalog && !force) {
      view.error = !!catalogError;
      view.loading = !view.error;
      update();
      return;
    }
    update();
    try {
      const data = await getCatalog($('#launch-role').value, force);
      if (sequence !== view.sequence) return;
      waitingForCatalog = false;
      catalogError = '';
      if (view.data?.version !== data.version) {
        view.data = data;
        fillFilters(view);
        build(view, data);
        if (view.name === 'launch') for (const id of selected) if (!data.cases.some(test => test.id === id)) selected.delete(id);
      }
      apply(view);
    } catch (error) { if (sequence === view.sequence) { view.error = true; catalogError = error.message; notice(error.message, true); } }
    finally { if (sequence === view.sequence) { view.loading = false; update(); } }
  }

  function update() {
    const busy = !connected || launching || ['starting', 'running', 'stopping'].includes(runner.status) || getHistory()?.runs.some(run => run.status === 'running');
    const view = views.launch;
    for (const id of ['launch-role', 'launch-headed', 'launch-workers']) $(`#${id}`).disabled = !!busy;
    $('#case-options').disabled = !!busy || !view.data || view.loading || view.error;
    const tests = casesToRun();
    $('#launch-start').disabled = !!busy || view.loading || view.error || !tests.length || !getHistory()?.token || !$('#launch-workers').checkValidity();
    $('#launch-stop').hidden = !runner.runId || !['running', 'stopping'].includes(runner.status);
    $('#launch-stop').disabled = !connected || !getHistory()?.token || stopping || runner.status !== 'running';
    $('#launch-stop').textContent = stopping || runner.status === 'stopping' ? 'Останавливается…' : 'Остановить';
    $('#select-cases').disabled = !!busy || view.loading || view.error || !view.visible;
    $('#clear-cases').disabled = !!busy || !selected.size;
    $('#select-cases').textContent = $('#case-search').value.trim() ? 'Выбрать найденные' : 'Выбрать все';
    $('#selected-count').textContent = view.loading ? 'Обновление…' : `Выбрано ${selected.size} · найдено ${view.visible || 0} из ${view.data?.cases.length || 0}`;
    $('#launch-command').textContent = tests.length ? displayCommand(testArguments(tests, executionOptions())) : '';
    execution.update(runner);
    for (const name of ['launch', 'documentation']) {
      const item = views[name];
      $(`#${name}-catalog-refresh`).disabled = item.loading || !!busy;
      const target = $(name === 'launch' ? '#case-list' : '#documentation');
      target.setAttribute('aria-busy', String(item.loading));
      if (!item.data) {
        const text = catalogError || 'Загрузка каталога…';
        if (target.textContent !== text) {
          const message = element('p', text, 'hint');
          message.setAttribute('role', 'status');
          target.replaceChildren(message);
        }
      }
    }
  }

  async function showView(name, navigate = true) {
    if (!['launch', 'documentation', 'reports', 'diagnostics'].includes(name)) name = 'reports';
    for (const tab of document.querySelectorAll('[data-view]')) {
      tab.classList.toggle('active', tab.dataset.view === name);
      if (tab.dataset.view === name) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
    }
    for (const view of ['launch', 'documentation', 'reports', 'diagnostics']) $(`#${view}-view`).hidden = name !== view;
    if (navigate) {
      const hash = `#${name === 'launch' ? execution.path() : name}`;
      if (location.hash !== hash) history.pushState(null, '', hash);
    } else if (name === 'launch') execution.show(location.hash === '#launch/execution' ? 'execution' : 'selection', false, false);
    notice('');
    if (views[name]) await load(views[name]);
    update();
  }

  for (const tab of document.querySelectorAll('[data-view]')) {
    tab.addEventListener('click', event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (tab.dataset.view === 'launch') execution.show('selection', false, false);
      showView(tab.dataset.view);
    });
  }
  $('#execution-link').addEventListener('click', event => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    execution.show('execution');
    showView('launch');
  });
  for (const view of Object.values(views)) {
    $(`#${view.name}-catalog-refresh`).addEventListener('click', () => load(view, true));
    for (const name of ['section', 'purpose', 'permission']) $(`#${view.name}-${name}`).addEventListener('change', () => {
      apply(view);
    });
    $(view.name === 'launch' ? '#case-search' : '#documentation-search').addEventListener('input', () => apply(view));
  }
  $('#launch-role').addEventListener('change', () => { saveLaunch(); load(views.launch); });
  for (const id of ['launch-headed', 'launch-workers']) $(`#${id}`).addEventListener('input', () => { saveLaunch(); update(); });
  $('#select-cases').addEventListener('click', () => {
    for (const test of views.launch.data.cases) if (matches(views.launch, test)) selected.add(test.id);
    apply(views.launch);
  });
  $('#clear-cases').addEventListener('click', () => { selected.clear(); apply(views.launch); });
  $('#runner-report').addEventListener('click', event => {
    if ($('#runner-report').getAttribute('href') === '#reports') { event.preventDefault(); showView('reports'); }
  });
  $('#launch-stop').addEventListener('click', async () => {
    if ($('#launch-stop').disabled) return;
    stopping = true;
    update();
    try { setRunner(await request('stop', { runId: runner.runId })); }
    catch (error) { notice(error.message, true); }
    finally { stopping = false; update(); }
  });
  $('#launch-form').addEventListener('submit', async event => {
    event.preventDefault();
    if ($('#launch-start').disabled) return;
    launching = true;
    runner = { status: 'starting', count: casesToRun().length, started: Date.now(), output: '' };
    execution.show('execution');
    update();
    try {
      setRunner(await request('run', { role: $('#launch-role').value, version: views.launch.data.version,
        ids: [...selected], ...executionOptions() }));
    } catch (error) { runner = { status: 'failed', output: error.message }; await load(views.launch, true); }
    finally { launching = false; update(); }
  });
  function setRunner(next, reset = false) {
    if (!reset && Number.isInteger(next.revision) && Number.isInteger(runner.revision) && next.revision < runner.revision) return;
    runner = next;
    update();
  }
  async function setDocuments(data) {
    catalogError = data.catalogError || '';
    waitingForCatalog = !!catalogError || !Object.keys(data.catalogs).length;
    cached.clear();
    for (const [role, snapshot] of Object.entries(data.catalogs)) cached.set(role, { data: snapshot, etag: `"${snapshot.version}"` });
    for (const view of Object.values(views)) {
      if (waitingForCatalog) {
        view.sequence++;
        view.data = null;
        view.nodes.clear();
        view.groups.clear();
        view.loading = !catalogError;
        view.error = !!catalogError;
      } else if (view.requested) await load(view);
    }
    update();
  }
  const restoreView = () => showView(location.hash.slice(1).split('/')[0] || 'reports', false);
  window.addEventListener('hashchange', restoreView);
  restoreView();
  return { update, setRunner, setDocuments,
    setCatalogError(message) { return setDocuments({ catalogs: {}, catalogError: message }); },
    setConnected(value) { connected = value; update(); },
    versions: () => Object.fromEntries([...cached].filter(([, entry]) => entry.data).map(([role, entry]) => [role, entry.data.version])) };
}
