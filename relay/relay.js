/*
 * Страница-посредник. Встраивается во вкладку с плеером, принимает записанный Blob из скрипта
 * записи (передать Blob расширению напрямую нельзя — сообщения сериализуются в JSON) и отдаёт
 * его фоновому worker'у как blob-адрес расширения, по которому работает chrome.downloads.
 */
(() => {
  'use strict';

  const HELD = new Map(); // blob-адрес → таймер страховочного освобождения
  const LIMIT_MS = 30 * 60 * 1000;

  function release(url) {
    const timer = HELD.get(url);
    if (!timer) return;
    clearTimeout(timer);
    HELD.delete(url);
    URL.revokeObjectURL(url);
  }

  window.addEventListener('message', async (e) => {
    const data = e.data;
    if (e.source !== window.parent || !data || data.source !== 'media-kit' || !(data.blob instanceof Blob)) return;

    let url = '';
    try {
      url = URL.createObjectURL(data.blob);
      HELD.set(url, setTimeout(() => release(url), LIMIT_MS));
      const res = await chrome.runtime.sendMessage({
        type: 'YT_FILE',
        url: url,
        filename: data.filename,
        size: data.blob.size
      });
      window.parent.postMessage({
        source: 'media-kit-relay',
        type: 'accepted',
        ok: !!(res && res.downloadId),
        error: res && res.error
      }, '*');
    } catch (err) {
      release(url);
      window.parent.postMessage({ source: 'media-kit-relay', type: 'accepted', ok: false, error: err && err.message }, '*');
    }
  });

  // Фоновый worker подтверждает, что загрузка закончилась, — адрес больше не нужен
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'YT_FILE_RELEASE') release(msg.url);
  });
})();
