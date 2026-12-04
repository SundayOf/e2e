import { runTitle, sectionTags } from './run-summary.mjs';

const labels = { starting: 'Запускается…', running: 'Выполняется', stopping: 'Останавливается…', passed: 'Завершён', failed: 'Завершён с ошибками',
  timedout: 'Таймаут', interrupted: 'Прерван', skipped: 'Пропущен', idle: '' };
const testLabels = { passed: 'Пройден', failed: 'Ошибка', timedout: 'Таймаут', interrupted: 'Прерван',
  skipped: 'Пропущен', notRun: 'Не запускался', running: 'Выполняется' };
const active = run => ['starting', 'running', 'stopping'].includes(run?.status);

export function statusIcon(element, status) {
  const icon = element('span', undefined, `status-icon ${status}`);
  icon.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [key, value] of Object.entries({ viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) svg.setAttribute(key, value);
  const use = document.createElementNS(svg.namespaceURI, 'use');
  const name = active({ status }) ? 'running' : ['passed', 'skipped', 'interrupted'].includes(status) ? status : 'failed';
  use.setAttribute('href', `#${name}`);
  svg.append(use);
  icon.append(svg);
  return icon;
}

export function setupExecutionUI({ element, getHistory }) {
  const $ = selector => document.querySelector(selector);
  let pane = location.hash === '#launch/execution' ? 'execution' : 'selection';
  let current;
  let timer;
  let displayedRun;
  const rows = new Map();
  const tabs = [$('#launch-selection-tab'), $('#launch-execution-tab')];
  const badge = $('#launch-status');
  const badgeCount = element('span');
  let badgeState;
  for (const [id, status] of [['passed', 'passed'], ['failed', 'failed'], ['skipped', 'skipped']]) {
    $(`#execution-${id}`).replaceChildren(statusIcon(element, status), element('span', '0'));
  }

  function path() { return pane === 'execution' ? 'launch/execution' : 'launch'; }
  function show(name, focus = false, navigate = true) {
    pane = name;
    $('#launch-form').hidden = pane !== 'selection';
    $('#execution-view').hidden = pane !== 'execution';
    for (const [index, tab] of tabs.entries()) {
      const selected = (index === 0 ? 'selection' : 'execution') === pane;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (focus && selected) tab.focus();
    }
    if (navigate && !$('#launch-view').hidden && location.hash !== `#${path()}`) history.pushState(null, '', `#${path()}`);
    updateClock();
  }
  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener('click', () => show(index === 0 ? 'selection' : 'execution'));
    tab.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - index;
      show(next === 0 ? 'selection' : 'execution', true);
    });
  }

  function updateClock() {
    clearInterval(timer);
    const tick = () => {
      const milliseconds = current?.started
        ? (current.ended || (active(current) ? Date.now() : current.started)) - current.started : null;
      const seconds = Math.max(0, Math.floor(milliseconds / 1000));
      $('#execution-time').textContent = milliseconds === null ? ''
        : `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
    };
    tick();
    if (active(current) && pane === 'execution' && !$('#launch-view').hidden && !document.hidden) timer = setInterval(tick, 1000);
  }

  function update(runner) {
    const history = getHistory();
    const matching = history?.runs.find(run => run.id === runner.runId);
    const external = history?.runs.find(run => run.status === 'running');
    current = active(runner) ? { id: runner.runId, started: runner.started, ...matching, status: runner.status, total: matching?.total ?? runner.count }
      : external || matching || (runner.status === 'failed' ? { status: 'failed' } : history?.runs[0]);
    const tests = current?.tests || [];
    const key = current?.id;
    if (key !== displayedRun) { rows.clear(); $('#execution-tests').replaceChildren(); $('#execution-log').open = false; displayedRun = key; }
    const completed = tests.filter(test => ['passed', 'failed', 'timedout', 'skipped'].includes(test.status)).length;
    const total = current?.total ?? tests.length;
    const failedStart = current?.status === 'failed' && !current.id;
    $('#runner-status').textContent = failedStart ? 'Ошибка запуска' : current ? labels[current.status] || current.status : '';
    $('#runner-status').className = current?.status || '';
    $('#execution-title').textContent = current ? runTitle(current) : 'Выполнение';
    $('#execution-sections').replaceChildren(sectionTags(element, current?.sections));
    $('#execution-completed').textContent = total ? `${completed} из ${total}` : '';
    if (badgeState !== current?.status || !badge.childNodes.length) {
      badgeState = current?.status;
      badge.replaceChildren(statusIcon(element, badgeState), badgeCount);
    }
    badgeCount.textContent = total ? `${completed}/${total}` : '';
    badge.className = current?.status || '';
    badge.style.visibility = current ? 'visible' : 'hidden';
    const launchLink = $('#execution-link');
    const description = current ? `${labels[current.status] || current.status}${total ? `: ${completed} из ${total}` : ''}` : 'Тесты ещё не запускались';
    launchLink.title = description;
    launchLink.setAttribute('aria-description', description);
    const progress = $('#execution-progress');
    progress.hidden = !total;
    progress.max = total || 1;
    progress.value = completed;
    $('#execution-counts').hidden = !total;
    $('#execution-passed').lastElementChild.textContent = tests.filter(test => test.status === 'passed').length;
    $('#execution-failed').lastElementChild.textContent = tests.filter(test => ['failed', 'timedout'].includes(test.status)).length;
    $('#execution-skipped').lastElementChild.textContent = tests.filter(test => test.status === 'skipped').length;
    const report = $('#runner-report');
    report.hidden = !current?.reportUrl;
    if (current?.reportUrl) report.href = current.reportUrl;
    $('#execution-empty').hidden = !!tests.length;
    $('#execution-empty').textContent = !current ? 'Тесты ещё не запускались.' : failedStart ? 'Запуск не выполнен. Причина указана в логе.' : active(current)
      ? 'Ожидание списка тестов…' : 'Список тестов не сохранён. Подробности доступны в отчёте.';
    const seen = new Set();
    for (const test of tests) {
      const id = `${test.project || ''}:${test.id}`;
      seen.add(id);
      let row = rows.get(id);
      if (!row) {
        row = { node: element('div', undefined, 'execution-test') };
        row.node.setAttribute('role', 'listitem');
        rows.set(id, row);
        $('#execution-tests').append(row.node);
      }
      const version = JSON.stringify([test.status, test.title, test.duration]);
      if (row.version === version) continue;
      row.version = version;
      row.node.replaceChildren(element('span', testLabels[test.status] || test.status, `test-status ${test.status}`),
        element('span', test.title, 'execution-test-title'),
        element('span', test.duration === undefined ? '' : `${(test.duration / 1000).toFixed(1)} с`, 'hint'));
    }
    for (const [id, row] of rows) if (!seen.has(id)) { row.node.remove(); rows.delete(id); }
    const output = $('#runner-output');
    const text = runner.runId === current?.id || !current?.id ? runner.output || '' : '';
    $('#execution-log').hidden = !text;
    const atBottom = output.scrollTop + output.clientHeight >= output.scrollHeight - 24;
    if (output.textContent !== text) { output.textContent = text; if (atBottom) output.scrollTop = output.scrollHeight; }
    updateClock();
  }

  document.addEventListener('visibilitychange', updateClock);
  window.addEventListener('pagehide', () => clearInterval(timer));
  show(pane, false, false);
  return { show, update, path };
}
