/*
 * Сканирование фрейма по требованию. Фоновый worker впрыскивает этот файл через
 * chrome.scripting.executeScript({ files: [...] }) в изолированный мир фрейма; результатом
 * служит значение последнего выражения файла (Promise дочитывается браузером).
 * Файл самодостаточный (в контент-скриптах нет импортов), ничего не подписывает
 * и ничего не оставляет на странице.
 *
 * Возвращает { pageTitle, origin, items }. Элемент items:
 *   url          абсолютный адрес (http(s), blob: или data:)
 *   type         video | audio | stream
 *   kind         element | link | resource | segments
 *   title        подпись элемента (атрибут title, aria-label, figcaption…), может быть пустой
 *   ext, mime    расширение из адреса и MIME из <source type>, data: или blob-объекта
 *   duration, width, height   метаданные <video>/<audio>, если уже загружены
 *   hidden       элемент скрыт стилями (в конце списка)
 *   downloadable false, если файл нельзя сохранить напрямую; причина — в reason
 */
(async () => {
  'use strict';

  const VIDEO_EXTS = new Set(['mp4', 'webm', 'mkv', 'mov', 'm4v', 'ogv', 'avi', 'flv', 'ts', 'm2ts', 'mts', '3gp', '3g2']);
  const AUDIO_EXTS = new Set(['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac', 'wma', 'amr', 'aiff', 'aif']);
  const STREAM_EXTS = new Set(['m3u8', 'mpd']);
  // Расширения, которые встречаются только у сегментов потоков.
  const SEGMENT_ONLY_EXTS = new Set(['ts', 'm2ts', 'mts', 'm4s', 'cmfv', 'cmfa']);
  // Много однотипных файлов (mp4, aac…) из папки, где лежит плейлист, — тоже сегменты.
  const SEGMENT_GROUP_MIN = 8;
  const MEDIA_PARENT = /^(VIDEO|AUDIO)$/;
  const OG_MEDIA = new Set([
    'og:video', 'og:video:url', 'og:video:secure_url',
    'og:audio', 'og:audio:url', 'og:audio:secure_url',
    'twitter:player:stream'
  ]);

  const items = [];
  const byUrl = new Set();
  let syntheticId = 0;

  function parseUrl(raw) {
    try { return new URL(raw, document.baseURI); } catch (e) { return null; }
  }

  function resolveUrl(raw) {
    const u = parseUrl(raw);
    if (!u || !/^(https?:|blob:|data:)$/.test(u.protocol)) return '';
    return u.href;
  }

  function extOf(pathname) {
    const m = /\.([a-z0-9]{1,5})$/i.exec(pathname || '');
    return m ? m[1].toLowerCase() : '';
  }

  function typeOfExt(ext) {
    ext = String(ext || '').toLowerCase();
    if (VIDEO_EXTS.has(ext)) return 'video';
    if (AUDIO_EXTS.has(ext)) return 'audio';
    if (STREAM_EXTS.has(ext)) return 'stream';
    return '';
  }

  // Тип файла по URL: для data: смотрим MIME, для остальных — расширение пути.
  function typeOf(u) {
    if (u.protocol === 'data:') return typeOfExt(mimeOf(u).split('/')[1]);
    return typeOfExt(extOf(u.pathname));
  }

  function mimeOf(u) {
    if (u.protocol !== 'data:') return '';
    const m = /^data:([^;,]+)/i.exec(u.href);
    return m ? m[1].toLowerCase() : '';
  }

  function cleanText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  }

  function add(item) {
    if (!item.url || byUrl.has(item.url)) return;
    byUrl.add(item.url);
    items.push(Object.assign({
      type: 'video', kind: 'resource', title: '', ext: '', mime: '',
      duration: null, width: null, height: null, hidden: false, downloadable: true, reason: null
    }, item));
  }

  function removeItem(url) {
    const i = items.findIndex((it) => it.url === url);
    if (i >= 0) items.splice(i, 1);
    byUrl.delete(url);
  }

  // ---------- <video> и <audio> ----------

  function srcObjectKind(obj) {
    if (!obj) return '';
    const tag = Object.prototype.toString.call(obj);
    if (tag === '[object MediaSource]' || typeof obj.addSourceBuffer === 'function') return 'mediasource';
    if (tag === '[object MediaStream]' || typeof obj.getVideoTracks === 'function') return 'mediastream';
    return 'stream';
  }

  function isHidden(el) {
    const cs = getComputedStyle(el);
    return cs.visibility === 'hidden' || el.getClientRects().length === 0;
  }

  // Подпись, относящаяся именно к этому элементу; пустая, если такой нет.
  function ownTitle(el) {
    const attrs = ['title', 'aria-label', 'data-title', 'data-video-title', 'data-track-title'];
    for (const a of attrs) {
      const v = el.getAttribute(a);
      if (v) return cleanText(v);
    }
    const figure = el.closest('figure');
    const caption = figure && figure.querySelector('figcaption');
    if (caption) return cleanText(caption.textContent);
    const labelled = el.closest('[aria-label],[data-title],[data-video-title],[data-track-title]');
    if (labelled) {
      for (const a of attrs.slice(1)) {
        const v = labelled.getAttribute(a);
        if (v) return cleanText(v);
      }
    }
    return '';
  }

  function addMediaElement(el) {
    const type = el.tagName === 'VIDEO' ? 'video' : 'audio';
    const common = {
      type: type,
      kind: 'element',
      title: ownTitle(el),
      duration: Number.isFinite(el.duration) && el.duration > 0 ? Math.round(el.duration) : null,
      // <audio> невидим по определению — не считаем его скрытым
      hidden: type === 'video' ? isHidden(el) : false
    };
    if (type === 'video' && el.videoWidth) {
      common.width = el.videoWidth;
      common.height = el.videoHeight;
    }
    const streamKind = srcObjectKind(el.srcObject);

    // <source> идут первыми: у них есть MIME, а у выбранного браузером currentSrc — нет
    const candidates = [];
    const seen = new Set();
    const push = (raw, mime) => {
      const url = resolveUrl(raw);
      if (!url || seen.has(url)) return;
      seen.add(url);
      const u = parseUrl(url);
      candidates.push({ url: url, mime: mime || mimeOf(u), ext: u.protocol === 'data:' ? '' : extOf(u.pathname) });
    };
    for (const child of el.children) {
      if (child.tagName === 'SOURCE' && child.getAttribute('src')) {
        push(child.getAttribute('src'), child.getAttribute('type') || '');
      }
    }
    if (el.getAttribute('src')) push(el.getAttribute('src'), '');
    if (el.currentSrc) push(el.currentSrc, '');

    for (const c of candidates) {
      const u = parseUrl(c.url);
      // Тип определяет сам элемент; адрес может лишь уточнить, что это поток (m3u8/mpd)
      const item = Object.assign({}, common, c, { type: typeOf(u) === 'stream' ? 'stream' : type });
      if (streamKind) {
        item.downloadable = false;
        item.reason = streamKind;
      }
      add(item);
    }

    // Поток без адреса (например, камера через srcObject) — только показать
    if (!candidates.length && streamKind) {
      add(Object.assign({}, common, {
        url: 'about:mediastream#' + (++syntheticId),
        downloadable: false,
        reason: streamKind
      }));
    }
  }

  // ---------- ссылки, <object>/<embed>, <source> вне плеера, og:meta ----------

  function addLinked(el, attr) {
    const raw = el.getAttribute(attr);
    if (!raw) return;
    const url = resolveUrl(raw);
    if (!url) return;
    const u = parseUrl(url);
    const type = typeOf(u);
    if (!type) return;
    add({
      url: url,
      type: type,
      kind: 'link',
      title: cleanText(el.textContent) || cleanText(el.getAttribute('title')),
      ext: u.protocol === 'data:' ? '' : extOf(u.pathname),
      mime: mimeOf(u)
    });
  }

  function addMeta(el, fallbackTitle) {
    const key = el.getAttribute('property') || el.getAttribute('name') || '';
    if (!OG_MEDIA.has(key)) return;
    const raw = el.getAttribute('content');
    const url = raw && resolveUrl(raw);
    if (!url) return;
    const u = parseUrl(url);
    const type = typeOf(u);
    if (!type) return;
    add({ url: url, type: type, kind: 'link', title: fallbackTitle, ext: extOf(u.pathname), mime: mimeOf(u) });
  }

  // ---------- плеер YouTube: данные для панели записи ----------

  // Файлы с YouTube скачать нельзя (см. background.js), поэтому для плеера собираем не адреса,
  // а сведения о ролике — их достаточно, чтобы предложить запись воспроизведения.
  function youtubeInfo() {
    const host = location.hostname;
    const looksLikeYouTube = /(^|\.)youtube(-nocookie)?\.com$/.test(host) || host === 'youtu.be' ||
      !!document.getElementById('movie_player');
    if (!looksLikeYouTube) return null;
    const video = document.querySelector('#movie_player video');
    const match = location.pathname.match(/^\/(?:embed|shorts|live|v)\/([\w-]{6,})/);
    const named = document.querySelector('ytd-channel-name a, #owner ytd-channel-name, link[itemprop="name"], meta[itemprop="author"]');
    const titled = document.querySelector('meta[property="og:title"], meta[name="title"]');
    const title = ((titled && titled.getAttribute('content')) || document.title || '')
      .replace(/\s*[-·|]\s*YouTube\s*$/i, '').trim();
    return {
      videoId: new URLSearchParams(location.search).get('v') || (match ? match[1] : ''),
      title: title.slice(0, 200),
      author: ((named && (named.getAttribute('content') || named.textContent)) || '').replace(/\s+/g, ' ').trim().slice(0, 120),
      durationSec: video && Number.isFinite(video.duration) ? Math.round(video.duration) : null,
      width: video ? video.videoWidth : 0,
      height: video ? video.videoHeight : 0
    };
  }

  // ---------- ресурсы, уже загруженные страницей (Performance API) ----------

  function addResources() {
    let entries;
    try { entries = performance.getEntriesByType('resource'); } catch (e) { return; }

    const segmentGroups = new Map(); // папка + расширение → список URL
    const fileGroups = new Map();
    const dirOf = (u) => u.origin + u.pathname.slice(0, u.pathname.lastIndexOf('/') + 1);
    const groupKey = (u, ext) => dirOf(u) + '|' + ext;
    const toGroup = (map, key, url) => {
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(url);
    };

    for (const entry of entries) {
      const u = parseUrl(entry.name);
      if (!u || !/^https?:$/.test(u.protocol)) continue;
      const ext = extOf(u.pathname);
      let type = typeOfExt(ext);
      if (!type) {
        // Адрес без расширения, но запрос инициировал сам <video>/<audio>
        if (entry.initiatorType !== 'video' && entry.initiatorType !== 'audio') continue;
        type = entry.initiatorType;
      }
      if (byUrl.has(entry.name)) continue;

      if (SEGMENT_ONLY_EXTS.has(ext)) {
        toGroup(segmentGroups, groupKey(u, ext), entry.name);
        continue;
      }
      add({ url: entry.name, type: type, kind: 'resource', ext: ext });
      if (type !== 'stream' && ext) toGroup(fileGroups, groupKey(u, ext), entry.name);
    }

    // Много однотипных файлов из папки, где лежит плейлист, — сегменты потока, а не отдельные файлы.
    const manifestDirs = new Set(items.filter((it) => it.type === 'stream')
      .map((it) => { const u = parseUrl(it.url); return u && /^https?:$/.test(u.protocol) ? dirOf(u) : ''; }));
    for (const [key, urls] of fileGroups) {
      if (urls.length < SEGMENT_GROUP_MIN || !manifestDirs.has(key.slice(0, key.lastIndexOf('|')))) continue;
      for (const url of urls) removeItem(url);
      segmentGroups.set(key, urls);
    }

    for (const [key, urls] of segmentGroups) {
      // Единственный сегмент оставляем обычным файлом
      if (urls.length < 2) {
        const u = parseUrl(urls[0]);
        const ext = extOf(u.pathname);
        add({ url: urls[0], type: typeOfExt(ext), kind: 'resource', ext: ext });
        continue;
      }
      const ext = key.slice(key.lastIndexOf('|') + 1);
      const dir = key.slice(0, key.lastIndexOf('|'));
      add({
        url: 'segments:' + dir + '*.' + ext,
        type: ext === 'aac' ? 'audio' : 'video',
        kind: 'segments',
        ext: ext,
        count: urls.length,
        downloadable: false,
        reason: 'segments'
      });
    }
  }

  // ---------- blob: файл или поток? ----------

  // blob: может быть как готовым файлом, так и потоком (MediaSource). Отличаем попыткой fetch:
  // файл отвечает и раскрывает MIME-тип, MediaSource — ошибку. Тело не читается.
  async function probeBlobs() {
    const blobs = items.filter((it) => /^blob:/i.test(it.url));
    await Promise.all(blobs.map(async (it) => {
      try {
        const res = await fetch(it.url);
        if (res.body) await res.body.cancel().catch(() => {});
        it.mime = it.mime || (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      } catch (e) {
        it.downloadable = false;
        it.reason = it.reason || 'mediasource';
      }
    }));
  }

  // ---------- обход DOM (включая открытые shadow root) ----------

  function scanDom() {
    const roots = [document];
    for (let i = 0; i < roots.length; i++) {
      for (const el of roots[i].querySelectorAll('*')) {
        if (el.shadowRoot) roots.push(el.shadowRoot);
        switch (el.tagName) {
          case 'VIDEO':
          case 'AUDIO':
            addMediaElement(el);
            break;
          case 'SOURCE':
            if (!el.parentElement || !MEDIA_PARENT.test(el.parentElement.tagName)) addLinked(el, 'src');
            break;
          case 'A':
            addLinked(el, 'href');
            break;
          case 'OBJECT':
            addLinked(el, 'data');
            break;
          case 'EMBED':
            addLinked(el, 'src');
            break;
          case 'META':
            addMeta(el, ogTitle);
            break;
        }
      }
    }
  }

  let ogTitle = '';
  try {
    const meta = document.querySelector('meta[property="og:title"], meta[name="og:title"], meta[name="twitter:title"]');
    ogTitle = meta ? cleanText(meta.getAttribute('content')) : '';
  } catch (e) { /* ignore */ }

  try {
    scanDom();
    addResources();
    await probeBlobs();
  } catch (e) {
    // вернуть то, что успели найти
  }

  const result = {
    pageTitle: document.title || '',
    origin: location.origin,
    youtube: window.top === window ? youtubeInfo() : null,
    items: items
  };
  // Запасной канал для фонового worker'а, если значение последнего выражения не вернётся
  globalThis.__mediaScanResult = result;
  return result;
})();
