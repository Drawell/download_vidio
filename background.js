/*
 * Фоновый service worker. Постоянные подписки — только на сообщения попапа и на смену
 * состояния загрузок; никакой работы не выполняется, пока пользователь не нажал кнопку.
 */
importScripts('common/common.js');

const MK = globalThis.MediaKit;
const SCAN_FILES = ['content/scan.js'];
// Ошибки, при которых стоит повторить скачивание из самой страницы: там запрос уходит
// с cookies и Referer, которые chrome.downloads не передаёт.
const RETRYABLE_ERRORS = new Set([
  'SERVER_FORBIDDEN', 'SERVER_BAD_CONTENT', 'SERVER_UNAUTHORIZED', 'SERVER_FAILED',
  'NETWORK_FAILED', 'NETWORK_TIMEOUT', 'NETWORK_INVALID_REQUEST'
]);
// Живые загрузки: в памяти (пока worker не уснул) и в storage.session (если уснул)
const liveDownloads = new Map();

const HANDLERS = {
  SCAN: scanTab,
  DOWNLOAD: downloadItem
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = msg && typeof msg.type === 'string' && HANDLERS[msg.type];
  if (!handler) return false;
  handler(msg)
    .then(sendResponse, (e) => sendResponse({ error: e && e.message ? e.message : String(e) }));
  return true; // ответ придёт асинхронно
});

// ---------- сканирование ----------

async function scanTab({ tabId }) {
  const frames = await listFrames(tabId);
  const results = await Promise.all(frames.map((f) => scanFrame(tabId, f.frameId)));
  const accessible = results.filter((r) => r.items);
  if (!accessible.length) throw new Error((results[0] && results[0].error) || 'Frame is not accessible');
  return {
    items: MK.mergeFrameResults(accessible),
    framesSkipped: results.filter((r) => !r.items && r.permissionDenied).length
  };
}

async function listFrames(tabId) {
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    if (frames && frames.length) return frames;
  } catch (e) { /* вкладка закрылась */ }
  return [{ frameId: 0 }];
}

async function scanFrame(tabId, frameId) {
  const target = { tabId: tabId, frameIds: [frameId] };
  try {
    let [res] = await chrome.scripting.executeScript({ target: target, files: SCAN_FILES });
    let payload = res && res.result;
    if (!payload || !Array.isArray(payload.items)) payload = null;

    if (!payload) {
      // Запасной путь на случай, если браузер не вернул значение последнего выражения файла
      const [again] = await chrome.scripting.executeScript({
        target: target,
        func: () => globalThis.__mediaScanResult
      });
      payload = again && again.result;
    }
    return {
      frameId: frameId,
      items: (payload && Array.isArray(payload.items)) ? payload.items : [],
      pageTitle: (payload && payload.pageTitle) || '',
      origin: (payload && payload.origin) || ''
    };
  } catch (e) {
    const message = (e && e.message) || String(e);
    return { error: message, permissionDenied: /cannot access|permission/i.test(message) };
  }
}

// ---------- скачивание ----------

async function downloadItem({ item, tabId, pageTitle }) {
  const frameId = item.frameId || 0;
  const filename = MK.buildFilename(item, pageTitle);
  const parts = MK.splitFilename(filename);

  if (/^(blob|data):/i.test(item.url)) {
    // blob: и data: существуют только внутри самого фрейма — сохраняем средствами страницы
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tabId, frameIds: [frameId] },
      world: 'MAIN',
      func: saveInPage,
      args: [item.url, parts.base, MK.EXT_BY_MIME, parts.ext]
    });
    const saved = res && res.result;
    if (!saved || saved.error) throw new Error(saved ? saved.error : 'Frame is not available');
    return { method: 'page', filename: saved.filename };
  }

  const downloadId = await chrome.downloads.download({
    url: item.url,
    filename: filename,
    conflictAction: 'uniquify'
  });
  const record = { tabId: tabId, frameId: frameId, url: item.url, base: parts.base, ext: parts.ext, retried: false };
  liveDownloads.set(downloadId, record);
  await chrome.storage.session.set({ ['dl:' + downloadId]: record });
  return { method: 'browser', downloadId: downloadId, filename: filename };
}

// Выполняется в MAIN world страницы; должна быть самодостаточной — её код сериализуется.
// Скачивает только через fetch → blob → <a download>: прямая ссылка на чужой источник
// без fetch привела бы к переходу вкладки на файл вместо загрузки.
async function saveInPage(url, base, extByMime, defaultExt) {
  let blob;
  try {
    const res = await fetch(url);
    if (!res.ok) return { error: 'HTTP ' + res.status };
    blob = await res.blob();
  } catch (e) {
    // MediaSource и прочие не-файлы по blob: не скачиваются
    return { error: /^blob:/i.test(url) ? 'Stream cannot be saved directly' : 'Fetch failed: ' + ((e && e.message) || e) };
  }
  const mime = (blob.type || '').split(';')[0].trim().toLowerCase();
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = base + '.' + (extByMime[mime] || defaultExt);
  a.rel = 'noopener';
  a.style.display = 'none';
  (document.body || document.documentElement).appendChild(a);
  // Клик без всплытия, чтобы обработчики страницы не могли его отменить
  a.dispatchEvent(new MouseEvent('click', { bubbles: false, cancelable: true, view: window }));
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 60000);
  return { filename: a.download, size: blob.size };
}

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta.state) return;
  if (delta.state.current === 'complete') {
    forgetDownload(delta.id);
    return;
  }
  if (delta.state.current === 'interrupted') {
    retryInPage(delta.id, delta.error && delta.error.current);
  }
});

async function retryInPage(downloadId, error) {
  const key = 'dl:' + downloadId;
  let record = liveDownloads.get(downloadId);
  if (!record) {
    const stored = await chrome.storage.session.get(key);
    record = stored[key];
  }
  if (!record) return;

  let reason = error;
  if (!reason) {
    const [d] = await chrome.downloads.search({ id: downloadId });
    reason = d && d.error;
  }
  if (record.retried || !RETRYABLE_ERRORS.has(reason)) {
    forgetDownload(downloadId);
    return;
  }
  record.retried = true;
  await chrome.storage.session.set({ [key]: record });
  // Попап (если открыт) покажет «повторяю» и начнёт отслеживать новую загрузку по имени файла
  chrome.runtime.sendMessage({
    type: 'DL_RETRY',
    downloadId: downloadId,
    filename: record.base + '.' + record.ext
  }).catch(() => {});
  let failure = '';
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: record.tabId, frameIds: [record.frameId] },
      world: 'MAIN',
      func: saveInPage,
      args: [record.url, record.base, MK.EXT_BY_MIME, record.ext]
    });
    failure = (res && res.result && res.result.error) || '';
  } catch (e) {
    // вкладка закрылась или ушла с адреса — повторить нельзя
    failure = 'Frame is not available';
  }
  if (failure) {
    chrome.runtime.sendMessage({ type: 'DL_RETRY_FAILED', downloadId: downloadId, error: failure }).catch(() => {});
  }
  forgetDownload(downloadId);
}

function forgetDownload(downloadId) {
  liveDownloads.delete(downloadId);
  chrome.storage.session.remove('dl:' + downloadId);
}

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove('scan:' + tabId);
});
