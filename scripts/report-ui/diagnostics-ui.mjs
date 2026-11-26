export function setupDiagnosticsUI({ element, button, notice }) {
  const zone = document.querySelector('#diagnostics-drop');
  const input = document.querySelector('#diagnostics-file');
  const list = document.querySelector('#diagnostics-recent');
  const empty = document.querySelector('#diagnostics-empty');
  const choice = document.querySelector('#diagnostics-choice');
  const viewerDialog = document.querySelector('#diagnostics-viewer');
  const pending = new Set();
  let database;
  let dragging = 0;
  let reading = false;
  let renderVersion = 0;
  const title = document.title;
  const finishLoading = () => document.documentElement.classList.remove('trace-restoring');

  async function storage(method, value) {
    database ??= new Promise((accept, reject) => {
      const request = indexedDB.open('report-diagnostics', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('files', { keyPath: 'id' });
      request.onsuccess = () => {
        request.result.onversionchange = () => request.result.close();
        accept(request.result);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Хранилище занято другой вкладкой.'));
    });
    const db = await database;
    return new Promise((accept, reject) => {
      const transaction = db.transaction('files', method === 'getAll' ? 'readonly' : 'readwrite');
      const request = transaction.objectStore('files')[method](value);
      transaction.oncomplete = () => accept(request.result);
      transaction.onabort = () => reject(transaction.error || request.error);
      transaction.onerror = () => reject(transaction.error || request.error);
    });
  }

  function openViewer(file, newTab, id, navigate = true) {
    if (newTab) {
      const popup = window.open('about:blank', '_blank');
      if (popup) popup.document.documentElement.style.background = getComputedStyle(document.body).backgroundColor;
      else notice('Новая вкладка заблокирована. Выберите «В текущей вкладке».', true);
      return popup;
    }
    const frame = document.createElement('iframe');
    frame.title = file.name;
    frame.src = '/trace/index.html';
    let viewer;
    let timeout;
    let observer;
    let originalFetch;
    let contextsRead = false;
    const cleanup = () => {
      window.removeEventListener('message', ready);
      clearTimeout(timeout);
      observer?.disconnect();
      if (originalFetch) viewer.fetch = originalFetch;
      viewerDialog.removeEventListener('close', cleanup);
      pending.delete(cleanup);
    };
    const ready = event => {
      if (event.origin !== location.origin || event.source !== viewer || event.data?.method !== 'ready') return;
      window.removeEventListener('message', ready);
      clearTimeout(timeout);
      const failed = error => {
        cleanup();
        viewerDialog.close();
        finishLoading();
        notice('Не удалось загрузить данные trace.', true);
        throw error;
      };
      originalFetch = viewer.fetch;
      viewer.fetch = async (...args) => {
        if (new URL(args[0].url ?? args[0], viewer.location.href).pathname !== '/trace/contexts') return originalFetch.apply(viewer, args);
        const response = await originalFetch.apply(viewer, args).catch(failed);
        const read = response.json.bind(response);
        response.json = async () => {
          const data = await read().catch(failed);
          contextsRead = true;
          return data;
        };
        return response;
      };
      // После чтения данных ждём, пока просмотрщик обновит свой интерфейс.
      observer = new MutationObserver(() => {
        if (!contextsRead) return;
        if (viewer.document.querySelector('.drop-target') && !viewer.document.querySelector('.processing-error')?.textContent.trim()) return;
        cleanup();
        finishLoading();
      });
      observer.observe(viewer.document.body, { childList: true, subtree: true, attributes: true, characterData: true });
      // Первичная загрузка файла не должна добавлять пустой просмотрщик в историю.
      const pushState = viewer.history.pushState;
      viewer.history.pushState = function (...args) {
        this.pushState = pushState;
        this.replaceState(...args);
      };
      viewer.postMessage({ method: 'load', params: { trace: file } }, location.origin);
    };
    window.addEventListener('message', ready);
    document.documentElement.classList.add('trace-restoring');
    document.title = `${file.name} — Playwright Trace Viewer`;
    // Отключено на время проверки собственных действий просмотрщика по Esc.
    // frame.addEventListener('load', () => frame.contentWindow.addEventListener('keydown', event => {
    //   if (event.key === 'Escape') {
    //     event.preventDefault();
    //     viewerDialog.close();
    //   }
    // }, true), { once: true });
    viewerDialog.append(frame);
    viewerDialog.showModal();
    viewer = frame.contentWindow;
    viewerDialog.addEventListener('close', cleanup, { once: true });
    if (navigate) history.pushState(null, '', `#diagnostics/trace/${id}`);
    pending.add(cleanup);
    timeout = setTimeout(() => {
      cleanup();
      finishLoading();
      viewerDialog.close();
      notice('Просмотрщик не ответил. Попробуйте открыть файл ещё раз.', true);
    }, 15_000);
    return true;
  }

  function chooseViewer(file, id) {
    document.querySelector('#diagnostics-choice-title').textContent = `Открыть ${file.name}`;
    choice.returnValue = '';
    return new Promise(resolve => {
      document.querySelector('#diagnostics-current').onclick = () => choice.close('current');
      document.querySelector('#diagnostics-new').onclick = () => choice.close('new');
      choice.addEventListener('close', () => resolve(choice.returnValue ? openViewer(file, choice.returnValue === 'new', id) : false), { once: true });
      choice.showModal();
    });
  }

  async function renderRecent() {
    const version = ++renderVersion;
    const entries = await storage('getAll');
    if (version !== renderVersion) return;
    entries.sort((a, b) => b.openedAt - a.openedAt);
    list.replaceChildren(...entries.map(entry => {
      const row = element('li');
      const open = button('', () => openFile(entry.file, entry.id), 'diagnostics-open');
      const size = entry.file.size >= 1024 ** 2 ? `${(entry.file.size / 1024 ** 2).toFixed(1)} МиБ` : `${(entry.file.size / 1024).toFixed(1)} КиБ`;
      open.append(element('span', entry.file.name, 'diagnostics-name'),
        element('span', `${size} · ${new Date(entry.openedAt).toLocaleString('ru-RU')}`, 'hint'));
      const remove = button('Убрать', async () => { await storage('delete', entry.id); await renderRecent(); });
      remove.setAttribute('aria-label', `Убрать ${entry.file.name} из недавних`);
      row.append(open, remove);
      return row;
    }));
    empty.hidden = entries.length > 0;
  }

  async function openFile(file, id) {
    if (!file?.name.toLowerCase().endsWith('.zip')) {
      notice('Выберите trace в ZIP-файле.', true);
      return;
    }
    if (reading) return;
    reading = true;
    zone.disabled = true;
    let opened;
    try {
      notice('');
      if (!id) {
        const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
        id = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
      }
      opened = await chooseViewer(file, id);
      if (!opened) return;
      await storage('put', { id, file, openedAt: Date.now() });
      if (opened !== true) opened.location.replace(`${location.pathname}#diagnostics/trace/${id}`);
      await renderRecent();
    } catch {
      if (opened && opened !== true) opened.close();
      notice(opened === true ? 'Trace открыт, но браузер не сохранил его в недавних.' : 'Не удалось сохранить файл для открытия trace.', true);
    } finally { reading = false; zone.disabled = false; }
  }

  viewerDialog.addEventListener('close', () => {
    viewerDialog.querySelector('iframe')?.remove();
    document.title = title;
    finishLoading();
  });
  viewerDialog.addEventListener('cancel', event => event.preventDefault());
  async function restoreViewer() {
    const hash = location.hash;
    const match = hash.match(/^#diagnostics\/trace\/([a-f0-9]{64})$/);
    if (viewerDialog.open) viewerDialog.close();
    if (choice.open) choice.close();
    if (!match) { finishLoading(); return; }
    document.documentElement.classList.add('trace-restoring');
    try {
      const entry = await storage('get', match[1]);
      if (location.hash !== hash) return;
      if (entry) openViewer(entry.file, false, entry.id, false);
      else { finishLoading(); notice('Файл больше не сохранён в этом браузере.', true); }
    } catch { finishLoading(); notice('Не удалось открыть сохранённый trace.', true); }
  }
  window.addEventListener('hashchange', restoreViewer);
  choice.addEventListener('click', event => {
    if (event.target !== choice) return;
    const bounds = choice.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) choice.close();
  });

  zone.addEventListener('click', () => input.click());
  input.addEventListener('change', () => { const file = input.files[0]; input.value = ''; if (file) openFile(file); });
  zone.addEventListener('dragenter', event => { event.preventDefault(); dragging++; zone.classList.add('dragging'); });
  zone.addEventListener('dragover', event => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; });
  zone.addEventListener('dragleave', () => { if (--dragging <= 0) { dragging = 0; zone.classList.remove('dragging'); } });
  zone.addEventListener('drop', event => {
    event.preventDefault();
    dragging = 0;
    zone.classList.remove('dragging');
    if (event.dataTransfer.files.length !== 1) { notice('Перетащите один trace.zip.', true); return; }
    openFile(event.dataTransfer.files[0]);
  });
  for (const type of ['dragover', 'drop']) window.addEventListener(type, event => {
    if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
  });
  window.addEventListener('pagehide', () => { for (const cleanup of [...pending]) cleanup(); });
  renderRecent().catch(() => { notice('Не удалось загрузить недавние файлы. Открытие trace остаётся доступным.', true); });
  restoreViewer();
}
