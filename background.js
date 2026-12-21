/*
 * Фоновый service worker. Постоянные подписки — только на сообщения попапа и на смену
 * состояния загрузок; никакой работы не выполняется, пока пользователь не нажал кнопку.
 */
importScripts('common/common.js');

const MK = globalThis.MediaKit;
const SCAN_FILES = ['content/scan.js'];
const RECORD_FILES = ['common/webm.js', 'content/record.js'];
// Ошибки, при которых стоит повторить скачивание из самой страницы: там запрос уходит
// с cookies и Referer, которые chrome.downloads не передаёт.
const RETRYABLE_ERRORS = new Set([
  'SERVER_FORBIDDEN', 'SERVER_BAD_CONTENT', 'SERVER_UNAUTHORIZED', 'SERVER_FAILED',
  'NETWORK_FAILED', 'NETWORK_TIMEOUT', 'NETWORK_INVALID_REQUEST'
]);
// Живые загрузки: в памяти (пока worker не уснул) и в storage.session (если уснул)
const liveDownloads = new Map();
// Записи воспроизведения по вкладкам: tabId → состояние, которое попап показывает как прогресс
const jobs = new Map();
// Загрузки записанных файлов: downloadId → { tabId, url }, чтобы освободить blob-адрес
const recordedDownloads = new Map();

const HANDLERS = {
  SCAN: scanTab,
  DOWNLOAD: downloadItem,
  YT_RECORD: startRecording,
  YT_STOP: stopRecording,
  YT_STATE: ({ tabId }) => ({ job: jobs.get(tabId) || null }),
  YT_PROGRESS: onRecordingProgress,
  YT_FILE: saveRecording
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = msg && typeof msg.type === 'string' && HANDLERS[msg.type];
  if (!handler) return false;
  handler(msg, sender)
    .then(sendResponse, (e) => sendResponse({ error: e && e.message ? e.message : String(e) }));
  return true; // ответ придёт асинхронно
});

// ---------- сканирование ----------

async function scanTab({ tabId }) {
  const frames = await listFrames(tabId);
  const results = await Promise.all(frames.map((f) => scanFrame(tabId, f.frameId)));
  const accessible = results.filter((r) => r.items);
  if (!accessible.length) throw new Error((results[0] && results[0].error) || 'Frame is not accessible');
  const top = accessible.find((r) => r.frameId === 0);
  const youtube = top && top.youtube ? Object.assign(top.youtube, await playerInfo(tabId)) : null;
  return {
    items: MK.mergeFrameResults(accessible),
    framesSkipped: results.filter((r) => !r.items && r.permissionDenied).length,
    youtube: youtube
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
      origin: (payload && payload.origin) || '',
      youtube: (payload && payload.youtube) || null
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
  if (recordedDownloads.has(delta.id)) {
    onRecordedDownload(delta);
    return;
  }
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

// ---------- YouTube и другие плееры: запись воспроизведения ----------
//
// Скачать файл с YouTube напрямую нельзя: сервер отдаёт лишь первый мегабайт любого потока,
// остальное идёт через закрытый протокол плеера. Поэтому ролик записывается так, как его
// декодирует сам браузер: content/record.js кодирует воспроизведение в WebM и через
// relay/relay.html передаёт файл сюда, а здесь он сохраняется обычной загрузкой.

async function startRecording({ tabId, mode, quality, filename }) {
  const current = jobs.get(tabId);
  if (current && isActive(current)) throw new Error('Запись уже идёт');
  const job = {
    jobId: String(Date.now()),
    tabId: tabId,
    state: 'starting',
    mode: mode,
    filename: filename,
    pos: 0,
    duration: null,
    size: 0,
    quiet: null,
    error: ''
  };
  jobs.set(tabId, job);
  await setBadge(tabId, true);

  await chrome.scripting.executeScript({
    target: { tabId: tabId },
    func: (p) => { globalThis.__mkRecord = p; },
    args: [{ jobId: job.jobId, mode: mode, filename: filename }]
  });
  if (quality) {
    // Закрепить качество (иначе плеер меняет разрешение на ходу) и обычный темп; прежние
    // настройки вернутся после записи.
    try {
      const [res] = await chrome.scripting.executeScript({
        target: { tabId: tabId }, world: 'MAIN', func: preparePlayer, args: [quality]
      });
      Object.assign(job, { previous: (res && res.result) || null });
    } catch (e) { /* плеер без API — пишем как есть */ }
  }

  chrome.scripting.executeScript({ target: { tabId: tabId }, files: RECORD_FILES }).then((results) => {
    const res = results && results[0] && results[0].result;
    if (res && res.error) failRecording(tabId, res.error);
    else if (!res || !res.ok) failRecording(tabId, 'Скрипт записи не вернул результат');
  }, (e) => failRecording(tabId, (e && e.message) || String(e)));
  broadcast(tabId);
  return { ok: true, jobId: job.jobId };
}

async function stopRecording({ tabId }) {
  const job = jobs.get(tabId);
  if (!job || !isActive(job)) return { ok: false };
  let stopped = false;
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: () => { const recorder = globalThis.__mkRecorder; if (!recorder) return false; recorder.stop(); return true; }
    });
    stopped = !!(res && res.result);
  } catch (e) { /* вкладка закрылась */ }
  if (!stopped) failRecording(tabId, 'Запись в этой вкладке не найдена');
  return { ok: stopped };
}

async function onRecordingProgress(msg, sender) {
  const tabId = sender.tab && sender.tab.id;
  const job = jobs.get(tabId);
  // Сообщения приходят только от текущей записи; от прошлой — игнорируются
  if (!job || job.jobId !== msg.jobId) return { ok: false };
  if (msg.state === 'recording' && job.state === 'starting') job.state = 'recording';
  if (msg.state === 'saving' && isActive(job)) job.state = 'saving';
  ['pos', 'duration', 'size', 'quiet'].forEach((k) => { if (msg[k] != null) job[k] = msg[k]; });
  broadcast(tabId);
  return { ok: true };
}

async function saveRecording({ url, filename }, sender) {
  const tabId = sender.tab && sender.tab.id;
  const job = jobs.get(tabId);
  if (!job || !isActive(job)) return { error: 'Запись не найдена' };
  const downloadId = await chrome.downloads.download({ url: url, filename: filename, conflictAction: 'uniquify' });
  recordedDownloads.set(downloadId, { tabId: tabId, url: url, jobId: job.jobId });
  job.state = 'downloading';
  job.downloadId = downloadId;
  broadcast(tabId);
  return { downloadId: downloadId };
}

function onRecordedDownload(delta) {
  const record = recordedDownloads.get(delta.id);
  const job = jobs.get(record.tabId);
  if (!delta.state) return;
  recordedDownloads.delete(delta.id);
  chrome.runtime.sendMessage({ type: 'YT_FILE_RELEASE', url: record.url }).catch(() => {});
  if (!job || job.jobId !== record.jobId) return;
  if (delta.state.current === 'complete') {
    job.state = 'done';
  } else {
    job.state = 'failed';
    job.error = delta.error && delta.error.current ? delta.error.current : 'Загрузка файла прервана';
  }
  finishRecording(job);
}

function failRecording(tabId, error) {
  const job = jobs.get(tabId);
  if (!job) return;
  job.state = 'failed';
  job.error = error || 'Неизвестная ошибка';
  finishRecording(job);
}

function finishRecording(job) {
  setBadge(job.tabId, false);
  if (job.previous && job.previous.quality) {
    chrome.scripting.executeScript({
      target: { tabId: job.tabId }, world: 'MAIN', func: restorePlayer, args: [job.previous]
    }).catch(() => {});
  }
  broadcast(job.tabId);
}

function isActive(job) {
  return job.state === 'starting' || job.state === 'recording' || job.state === 'saving' || job.state === 'downloading';
}

function broadcast(tabId) {
  chrome.runtime.sendMessage({ type: 'YT_JOB', tabId: tabId, job: jobs.get(tabId) }).catch(() => {});
}

function setBadge(tabId, on) {
  if (on) {
    chrome.action.setBadgeBackgroundColor({ color: '#dc2626', tabId: tabId }).catch(() => {});
    chrome.action.setBadgeTextColor({ color: '#ffffff', tabId: tabId }).catch(() => {});
  }
  chrome.action.setBadgeText({ text: on ? '●' : '', tabId: tabId }).catch(() => {});
}

// Выполняются в MAIN world страницы, где доступен объект плеера YouTube; самодостаточны.
function playerInfo() {
  const player = document.getElementById('movie_player');
  if (!player) return null;
  const info = { qualities: [], current: '' };
  try {
    if (typeof player.getAvailableQualityData === 'function') {
      info.qualities = player.getAvailableQualityData()
        .filter((q) => q && q.isPlayable !== false && q.quality)
        .map((q) => ({ quality: q.quality, label: q.qualityLabel || q.quality }));
    }
    if (typeof player.getPlaybackQuality === 'function') info.current = player.getPlaybackQuality() || '';
  } catch (e) { /* ignore */ }
  return info;
}

function preparePlayer(quality) {
  const player = document.getElementById('movie_player');
  if (!player) return null;
  const previous = {};
  try { previous.quality = player.getPlaybackQuality(); } catch (e) { /* ignore */ }
  try { previous.rate = player.getPlaybackRate(); } catch (e) { /* ignore */ }
  try {
    if (quality && typeof player.setPlaybackQualityRange === 'function') player.setPlaybackQualityRange(quality, quality);
  } catch (e) { /* ignore */ }
  try {
    if (typeof player.setPlaybackRate === 'function') player.setPlaybackRate(1);
  } catch (e) { /* ignore */ }
  return previous;
}

function restorePlayer(previous) {
  const player = document.getElementById('movie_player');
  if (!player || !previous) return;
  try {
    if (previous.quality && typeof player.setPlaybackQualityRange === 'function') {
      player.setPlaybackQualityRange(previous.quality, previous.quality);
    }
  } catch (e) { /* ignore */ }
  try {
    if (previous.rate && typeof player.setPlaybackRate === 'function') player.setPlaybackRate(previous.rate);
  } catch (e) { /* ignore */ }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove('scan:' + tabId);
  jobs.delete(tabId);
});
