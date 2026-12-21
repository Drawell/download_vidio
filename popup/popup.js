/*
 * Попап. Всё происходит по требованию: пока пользователь не нажал «Найти», расширение
 * ничего не сканирует. С фоновым worker'ом общается сообщениями:
 *   SCAN      — просканировать вкладку и вернуть список элементов
 *   DOWNLOAD  — скачать один элемент (каждая кнопка «Скачать» — отдельный запрос)
 *   DL_RETRY, DL_RETRY_FAILED — от worker'а: браузерная загрузка сорвалась, повторяем
 *                                из страницы (и сообщаем, если и он не удался)
 */
(() => {
  'use strict';

  const MK = globalThis.MediaKit;
  const ALL_ORIGINS = ['http://*/*', 'https://*/*'];
  // Страницы, куда расширениям доступа нет по определению
  const RESTRICTED = [
    /^chrome[-a-z]*:/i, /^edge:/i, /^about:/i, /^view-source:/i, /^devtools:/i,
    /^https:\/\/chromewebstore\.google\.com\//i, /^https:\/\/chrome\.google\.com\/webstore\//i
  ];
  const ICON = { video: '▶', audio: '♪', stream: '≋' };

  // Технические сообщения фонового worker'а → понятные подписи
  const ERROR_TEXT = {
    'Stream cannot be saved directly': 'поток нельзя сохранить напрямую',
    'Frame is not available': 'страница недоступна'
  };

  const NOTE = {
    mediasource: 'Поток MediaSource: цельный файл из плеера не сохранить. Скачивайте плейлист (m3u8/mpd) или отдельные файлы ниже.',
    mediastream: 'Живой поток (камера, эфир) — запись не поддерживается.',
    stream: 'Живой поток — запись не поддерживается.',
    segments: 'Сегменты потока: по отдельности бесполезны, скачивайте плейлист.',
    m3u8: 'HLS-плейлист: скачается только список сегментов. Видео целиком — через yt-dlp или ffmpeg.',
    mpd: 'DASH-манифест: скачается только описание потока. Видео целиком — через yt-dlp.'
  };

  const DOWNLOAD_ERROR = {
    USER_CANCELED: 'отменено',
    SERVER_FORBIDDEN: 'сервер запретил скачивание (403)',
    SERVER_BAD_CONTENT: 'сервер вернул ошибку',
    SERVER_UNAUTHORIZED: 'нужна авторизация (401)',
    SERVER_FAILED: 'ошибка сервера',
    NETWORK_FAILED: 'ошибка сети',
    NETWORK_TIMEOUT: 'время ожидания истекло',
    NETWORK_DISCONNECTED: 'нет соединения с сетью',
    NETWORK_INVALID_REQUEST: 'ошибка сетевого запроса',
    FILE_NO_SPACE: 'не хватает места на диске',
    FILE_ACCESS_DENIED: 'нет доступа к папке загрузок',
    FILE_NAME_TOO_LONG: 'слишком длинное имя файла',
    FILE_FAILED: 'ошибка записи файла',
    CRASH: 'сбой браузера'
  };

  const STR = {
    find: 'Найти видео и аудио',
    scanning: 'Ищу видео и аудио…',
    idleHint: 'Пока вы не нажмёте кнопку, расширение ничего не делает на странице.',
    found: 'Найдено',
    empty: 'На этой странице ничего не найдено.',
    emptyHint: 'Запустите воспроизведение и нажмите «Обновить»: плееры часто подгружают файлы только после старта.',
    restricted: 'На этой странице расширения не работают.',
    scanFailed: 'Не удалось прочитать страницу',
    download: 'Скачать',
    downloadPlaylist: 'Скачать плейлист',
    starting: 'Запуск…',
    downloading: 'Скачивается',
    downloaded: 'Скачано ✓',
    canceled: 'Отменено',
    downloadFailed: 'Не удалось скачать',
    unknownError: 'неизвестная ошибка',
    pageDownloadBlocked: 'браузер не начал загрузку из страницы — возможно, нужно разрешить загрузку нескольких файлов',
    startedInPage: 'Скачивание передано браузеру…',
    retrying: 'Повторяю через страницу…',
    copy: 'Ссылка',
    copyTitle: 'Копировать ссылку',
    copied: 'Скопировано ✓',
    grantAccess: 'Разрешить доступ ко всем сайтам',
    grantRevoke: 'Отозвать доступ ко всем сайтам',
    segmentsTitle: 'Сегменты потока',
    fromFrame: 'Из фрейма: ',
    hidden: 'скрытый'
  };

  const state = { tab: null, items: [], framesSkipped: 0, allSites: false, downloads: new Map(), busy: false };
  const busyIds = new Set();
  const main = document.getElementById('main');
  const footer = document.getElementById('footer');
  const countEl = document.getElementById('count');
  const rescanEl = document.getElementById('rescan');

  rescanEl.addEventListener('click', runScan);
  chrome.runtime.onMessage.addListener(onWorkerMessage);
  chrome.downloads.onChanged.addListener(onDownloadChanged);
  init();

  async function init() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    state.tab = tab || null;
    state.allSites = await chrome.permissions.contains({ origins: ALL_ORIGINS }).catch(() => false);

    if (!state.tab || RESTRICTED.some((re) => re.test(state.tab.url || ''))) {
      renderMessage(STR.restricted);
      return;
    }
    const cached = await loadCache();
    if (!cached) {
      renderIdle();
      return;
    }
    state.items = cached.items;
    state.framesSkipped = cached.framesSkipped || 0;
    await restoreDownloads();
    renderList();
  }

  // ---------- кэш последнего поиска: повторно не сканируем, пока адрес вкладки тот же ----------

  const cacheKey = () => 'scan:' + (state.tab && state.tab.id);

  async function loadCache() {
    try {
      const data = await chrome.storage.session.get(cacheKey());
      const cached = data[cacheKey()];
      return cached && cached.pageUrl === state.tab.url && Array.isArray(cached.items) ? cached : null;
    } catch (e) {
      return null;
    }
  }

  // Служебные поля состояния закачки в кэш не пишем: после переоткрытия они неактуальны
  const TRANSIENT = ['lastError', 'retrying', 'pageStarted', 'retryOf'];

  function saveCache() {
    if (!state.tab || state.tab.id == null) return Promise.resolve();
    const items = state.items.map((it) => {
      const copy = Object.assign({}, it);
      for (const key of TRANSIENT) delete copy[key];
      return copy;
    });
    return chrome.storage.session.set({
      [cacheKey()]: { pageUrl: state.tab.url, items: items, framesSkipped: state.framesSkipped, at: Date.now() }
    }).catch(() => {});
  }

  // ---------- поиск ----------

  async function runScan() {
    if (state.busy || !state.tab) return;
    state.busy = true;
    renderMessage(STR.scanning, 'spinner');

    let res = null;
    try {
      res = await chrome.runtime.sendMessage({ type: 'SCAN', tabId: state.tab.id });
    } catch (e) {
      res = { error: e.message };
    }
    state.busy = false;

    if (!res || res.error) {
      renderMessage(STR.scanFailed, '', res && res.error);
      return;
    }
    state.items = res.items || [];
    state.framesSkipped = res.framesSkipped || 0;
    state.downloads.clear();
    busyIds.clear();
    await saveCache();
    renderList();
  }

  // ---------- скачивание ----------

  async function startDownload(item) {
    if (!state.tab || busyIds.has(item.id)) return;
    busyIds.add(item.id);
    item.lastError = '';
    item.retrying = false;
    refreshItem(item);

    let res = null;
    try {
      res = await chrome.runtime.sendMessage({ type: 'DOWNLOAD', item, tabId: state.tab.id, pageTitle: state.tab.title });
    } catch (e) {
      res = { error: e.message };
    }
    busyIds.delete(item.id);

    if (!res || res.error) {
      item.lastError = describeError((res && res.error) || '');
      refreshItem(item);
      return;
    }
    item.lastError = '';
    if (res.downloadId) {
      state.downloads.set(item.id, { id: res.downloadId, state: 'in_progress', received: 0, total: 0, error: '' });
      item.downloadId = res.downloadId;
      item.pageStarted = false;
    } else {
      // Загрузку инициировала сама страница (blob:/data:) — найдём её в списке загрузок браузера
      state.downloads.delete(item.id);
      item.downloadId = null;
      item.pageStarted = true;
      trackPageDownload(item, res.filename);
    }
    saveCache();
    refreshItem(item);
  }

  // Загрузка из страницы не возвращает id, поэтому ищем её по имени файла.
  async function trackPageDownload(item, filename) {
    const pattern = filename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
    const since = Date.now() - 15000;
    for (let i = 0; i < 16; i++) {
      await sleep(500);
      if (item.lastError) return; // worker уже сообщил о неудаче
      const found = await chrome.downloads.search({ filenameRegex: pattern, startedAfter: since, limit: 1 }).catch(() => []);
      const d = found && found[0];
      if (!d) continue;
      item.pageStarted = false;
      item.retrying = false;
      item.downloadId = d.id;
      state.downloads.set(item.id, toTrack(d));
      saveCache();
      refreshItem(item);
      return;
    }
    // Браузер не начал загрузку: чаще всего ждёт разрешения на загрузку нескольких файлов
    item.pageStarted = false;
    item.retrying = false;
    item.lastError = STR.pageDownloadBlocked;
    refreshItem(item);
  }

  async function restoreDownloads() {
    const tracked = state.items.filter((it) => it.downloadId != null);
    const results = await Promise.all(tracked.map((it) => chrome.downloads.search({ id: it.downloadId }).catch(() => [])));
    results.forEach((found, i) => {
      if (found[0]) state.downloads.set(tracked[i].id, toTrack(found[0]));
    });
  }

  function toTrack(d) {
    return { id: d.id, state: d.state, received: d.bytesReceived || 0, total: d.totalBytes || 0, error: d.error || '' };
  }

  function onDownloadChanged(delta) {
    for (const [itemId, t] of state.downloads) {
      if (t.id !== delta.id) continue;
      if (delta.bytesReceived) t.received = delta.bytesReceived.current;
      if (delta.totalBytes) t.total = delta.totalBytes.current;
      if (delta.state) t.state = delta.state.current;
      if (delta.error) t.error = delta.error.current;
      const item = state.items.find((it) => it.id === itemId);
      if (item) refreshItem(item);
    }
  }

  function onWorkerMessage(msg) {
    if (!msg || (msg.type !== 'DL_RETRY' && msg.type !== 'DL_RETRY_FAILED')) return;
    const item = state.items.find((it) => msg.type === 'DL_RETRY'
      ? it.downloadId === msg.downloadId
      : it.retryOf === msg.downloadId);
    if (!item) return;
    if (msg.type === 'DL_RETRY') {
      state.downloads.delete(item.id);
      item.pageStarted = true;
      item.retrying = true;
      item.retryOf = msg.downloadId;
      item.downloadId = null;
      refreshItem(item);
      trackPageDownload(item, msg.filename);
      return;
    }
    // Повтор из страницы не удался: сообщаем причину и прекращаем ждать загрузку
    item.pageStarted = false;
    item.lastError = describeError(msg.error);
    refreshItem(item);
    return false;
  }

  // ---------- права на встроенные фреймы (по желанию) ----------

  async function grantAllSites() {
    const granted = await chrome.permissions.request({ origins: ALL_ORIGINS }).catch(() => false);
    if (!granted) return;
    state.allSites = true;
    await runScan();
  }

  async function revokeAllSites() {
    await chrome.permissions.remove({ origins: ALL_ORIGINS }).catch(() => {});
    state.allSites = false;
    renderList();
  }

  // ---------- отрисовка ----------

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  function setHeader(count) {
    countEl.hidden = count == null;
    rescanEl.hidden = count == null;
    if (count != null) countEl.textContent = STR.found + ': ' + count;
    footer.hidden = !state.allSites;
    footer.replaceChildren();
    if (state.allSites) {
      const revoke = el('button', 'btn--link', STR.grantRevoke);
      revoke.type = 'button';
      revoke.addEventListener('click', revokeAllSites);
      footer.append(revoke);
    }
  }

  function renderIdle() {
    const card = el('div', 'card');
    const btn = el('button', 'btn btn--primary btn--lg', STR.find);
    btn.type = 'button';
    btn.addEventListener('click', runScan);
    card.append(btn, el('p', 'hint', STR.idleHint));
    main.replaceChildren(card);
    setHeader(null);
  }

  function renderMessage(text, kind, detail) {
    const box = el('div', 'message');
    const row = el('div', 'message__text');
    if (kind === 'spinner') row.append(el('span', 'spinner'));
    row.append(document.createTextNode(text));
    box.append(row);
    if (detail) box.append(el('div', 'message__detail', detail));
    main.replaceChildren(box);
    setHeader(null);
  }

  function renderList() {
    const nodes = [];
    if (state.framesSkipped > 0 && !state.allSites) nodes.push(renderSkippedNotice());
    if (!state.items.length) {
      const box = el('div', 'message');
      box.append(el('div', 'message__text', STR.empty), el('div', 'message__detail', STR.emptyHint));
      nodes.push(box);
    } else {
      const list = el('div', 'list');
      for (const item of state.items) list.append(renderItem(item));
      nodes.push(list);
    }
    main.replaceChildren(...nodes);
    setHeader(state.items.length);
  }

  function renderSkippedNotice() {
    const n = state.framesSkipped;
    const notice = el('div', 'notice');
    notice.append(el('span', '', n + ' ' + plural(n, 'встроенный фрейм недоступен', 'встроенных фрейма недоступно', 'встроенных фреймов недоступно') + ' — плеер может быть внутри.'));
    const btn = el('button', 'btn--link', STR.grantAccess);
    btn.type = 'button';
    btn.addEventListener('click', grantAllSites);
    notice.append(btn);
    return notice;
  }

  function renderItem(item) {
    const row = el('div', 'item');
    row.dataset.id = item.id;
    if (item.hidden) row.classList.add('item--hidden');
    if (item.downloadable === false) row.classList.add('item--off');

    const icon = el('span', 'item__icon', ICON[item.type] || ICON.video);
    const body = el('div', 'item__body');
    const title = el('div', 'item__title', displayTitle(item));
    if (/^https?:/i.test(item.url) && item.url.length < 2000) title.title = item.url;
    body.append(title);

    const meta = metaLine(item);
    if (meta) body.append(el('div', 'item__meta', meta));
    if (item.frameOrigin && state.tab && /^https?:/i.test(item.frameOrigin) && originOf(item.frameOrigin) !== originOf(state.tab.url)) {
      body.append(el('div', 'item__meta', STR.fromFrame + item.frameOrigin));
    }
    const note = noteFor(item);
    if (note) body.append(el('div', 'item__note', note));
    body.append(el('div', 'item__status'));

    const actions = el('div', 'item__actions');
    const dl = el('button', 'btn btn--primary item__download', labelFor(item));
    dl.type = 'button';
    if (item.downloadable === false) {
      dl.disabled = true;
      dl.title = note || '';
    } else {
      dl.addEventListener('click', () => startDownload(item));
    }
    actions.append(dl);
    if (/^https?:/i.test(item.url)) {
      const copy = el('button', 'btn btn--ghost', STR.copy);
      copy.type = 'button';
      copy.title = STR.copyTitle;
      copy.addEventListener('click', () => copyUrl(item.url, copy));
      actions.append(copy);
    }
    row.append(icon, body, actions);
    refreshItem(item);
    return row;
  }

  function labelFor(item) {
    return item.type === 'stream' ? STR.downloadPlaylist : STR.download;
  }

  function displayTitle(item) {
    if (item.kind === 'segments') return STR.segmentsTitle + ': ' + item.count + ' шт.';
    const base = MK.baseNameOf(item.url);
    const name = base && !MK.isCryptic(base) ? base + (item.ext ? '.' + item.ext : '') : '';
    if (item.kind === 'resource') return name || item.pageTitle || MK.hostOf(item.url) || item.url;
    return item.title || name || item.pageTitle || MK.hostOf(item.url) || item.url;
  }

  function metaLine(item) {
    const parts = [];
    if (item.type === 'stream') parts.push(item.ext === 'mpd' ? 'DASH' : 'HLS');
    else if (item.mime && item.mime !== 'application/octet-stream') parts.push(item.mime);
    else if (item.ext) parts.push(item.ext.toUpperCase());
    if (item.duration) parts.push(MK.formatDuration(item.duration));
    if (item.width && item.height) parts.push(item.width + '×' + item.height);
    const host = MK.hostOf(item.url);
    if (host) parts.push(host);
    if (item.hidden) parts.push(STR.hidden);
    return parts.join(' · ');
  }

  function noteFor(item) {
    if (NOTE[item.reason]) return NOTE[item.reason];
    if (item.type === 'stream') return NOTE[item.ext] || '';
    return '';
  }

  // Обновляет строку элемента: статус загрузки и состояние кнопки «Скачать».
  function refreshItem(item) {
    const row = main.querySelector('.item[data-id="' + item.id + '"]');
    if (!row || item.downloadable === false) return;
    const btn = row.querySelector('.item__download');
    const t = state.downloads.get(item.id);
    let status = '';
    let kind = '';
    let label = labelFor(item);
    let disabled = false;

    if (busyIds.has(item.id)) {
      status = STR.starting; kind = 'progress'; label = STR.starting; disabled = true;
    } else if (t && t.state === 'in_progress') {
      const amount = t.total ? Math.floor(t.received / t.total * 100) + '%' : MK.formatBytes(t.received);
      status = STR.downloading + '… ' + amount; kind = 'progress'; label = STR.downloading; disabled = true;
    } else if (t && t.state === 'complete') {
      status = STR.downloaded; kind = 'ok';
    } else if (t && t.state === 'interrupted') {
      status = t.error === 'USER_CANCELED' ? STR.canceled
        : STR.downloadFailed + ': ' + (DOWNLOAD_ERROR[t.error] || t.error || STR.unknownError);
      kind = 'error';
    } else if (item.pageStarted) {
      status = item.retrying ? STR.retrying : STR.startedInPage; kind = 'progress';
    } else if (item.lastError) {
      status = STR.downloadFailed + ': ' + item.lastError; kind = 'error';
    }

    const node = row.querySelector('.item__status');
    node.textContent = status;
    node.className = 'item__status' + (kind ? ' item__status--' + kind : '');
    btn.textContent = label;
    btn.disabled = disabled;
  }

  async function copyUrl(url, button) {
    const prev = button.textContent;
    try {
      await navigator.clipboard.writeText(url);
    } catch (e) {
      // Запасной вариант для страниц без доступа к буферу обмена
      const ta = document.createElement('textarea');
      ta.value = url;
      document.body.append(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    button.textContent = STR.copied;
    setTimeout(() => { button.textContent = prev; }, 1500);
  }

  // ---------- утилиты ----------

  function describeError(error) {
    const text = String(error || '');
    return ERROR_TEXT[text] || text.replace(/^HTTP (\d+)$/, 'сервер ответил $1') || STR.unknownError;
  }

  function originOf(url) {
    const u = MK.parseUrl(url);
    return u ? u.origin : '';
  }

  function plural(n, one, few, many) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
    return many;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
})();
