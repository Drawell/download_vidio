/*
 * Общие помощники для фонового worker'а (подключается через importScripts) и попапа
 * (через <script src>). Преднамеренно обычный скрипт, а не модуль: один и тот же файл
 * должен работать в обоих контекстах.
 */
(function (root) {
  'use strict';

  const VIDEO_EXTS = new Set(['mp4', 'webm', 'mkv', 'mov', 'm4v', 'ogv', 'avi', 'flv', 'ts', 'm2ts', 'mts', '3gp', '3g2']);
  const AUDIO_EXTS = new Set(['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac', 'wma', 'amr', 'aiff', 'aif']);
  const STREAM_EXTS = new Set(['m3u8', 'mpd']);

  // MIME → расширение. Нужен и внутри страницы (MAIN world), поэтому передаётся туда аргументом.
  const EXT_BY_MIME = {
    'video/mp4': 'mp4', 'video/x-m4v': 'm4v', 'video/webm': 'webm', 'video/quicktime': 'mov',
    'video/ogg': 'ogv', 'video/mp2t': 'ts', 'video/x-matroska': 'mkv', 'video/3gpp': '3gp',
    'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac',
    'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav',
    'audio/flac': 'flac', 'audio/webm': 'webm', 'audio/amr': 'amr', 'audio/aiff': 'aiff', 'audio/x-aiff': 'aiff',
    'application/vnd.apple.mpegurl': 'm3u8', 'application/x-mpegurl': 'm3u8', 'audio/mpegurl': 'm3u8',
    'application/dash+xml': 'mpd'
  };

  const DEFAULT_EXT = { video: 'mp4', audio: 'mp3', stream: 'm3u8' };

  // Имена, которые ничего не говорят о содержимом: для них именем файла лучше сделать заголовок.
  const GENERIC_BASENAMES = new Set([
    'index', 'video', 'audio', 'download', 'file', 'play', 'media', 'stream', 'source', 'master',
    'manifest', 'playlist', 'videoplayback', 'playback', 'getvideo', 'getaudio', 'proxy'
  ]);

  const KIND_RANK = { element: 0, link: 1, resource: 2, segments: 3 };
  const TYPE_RANK = { video: 0, audio: 1, stream: 2 };

  const MAX_NAME_BYTES = 180; // с запасом до лимита 255 байт большинства файловых систем

  function parseUrl(url) {
    try { return new URL(String(url)); } catch (e) { return null; }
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

  function extFromMime(mime) {
    if (!mime) return '';
    return EXT_BY_MIME[String(mime).split(';')[0].trim().toLowerCase()] || '';
  }

  function extFromDataUrl(url) {
    const m = /^data:([^;,]+)/i.exec(url || '');
    return m ? extFromMime(m[1]) : '';
  }

  function hostOf(url) {
    const u = parseUrl(url);
    return u && u.protocol !== 'data:' ? u.host : '';
  }

  // Имя файла без расширения по URL (для blob:/data: вернёт пустую строку).
  function baseNameOf(url) {
    const u = parseUrl(url);
    if (!u || !/^https?:$/.test(u.protocol)) return '';
    let name = u.pathname.split('/').pop() || '';
    try { name = decodeURIComponent(name); } catch (e) { /* оставить как есть */ }
    return name.replace(/\.[a-z0-9]{1,5}$/i, '');
  }

  // Хэши и номера вместо осмысленного имени: "3f9a1c…", "12345".
  function isCryptic(name) {
    return /^[0-9a-f_-]{12,}$/i.test(name) || /^\d+$/.test(name);
  }

  function truncateBytes(s, max) {
    const enc = new TextEncoder();
    while (s && enc.encode(s).length > max) s = s.slice(0, -1);
    return s;
  }

  // Приводит имя к виду, который chrome.downloads принимает на любой ОС.
  function sanitizeFilename(name) {
    let s = String(name == null ? '' : name).normalize('NFC')
      .replace(/[\u0000-\u001F\u007F\u200B-\u200F\u2028-\u202E\u2066-\u2069\\/:*?"<>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s]+|[.\s]+$/g, '');
    s = truncateBytes(s, MAX_NAME_BYTES).replace(/[.\s]+$/g, '');
    if (!s) s = 'media';
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(s)) s = '_' + s;
    return s;
  }

  function pickBaseName(item) {
    const u = parseUrl(item.url) || {};
    const fromUrl = baseNameOf(item.url);
    const named = typeOfExt(extOf(u.pathname)) && fromUrl.length >= 4 &&
      !GENERIC_BASENAMES.has(fromUrl.toLowerCase()) && !isCryptic(fromUrl);
    if (named) return fromUrl;
    return item.title || item.pageTitle || fromUrl || hostOf(item.url) || 'media';
  }

  // Полное имя файла для элемента: осмысленное имя + расширение по URL, MIME или типу.
  function buildFilename(item, pageTitle) {
    const u = parseUrl(item.url) || {};
    const ext = typeOfExt(extOf(u.pathname)) ? extOf(u.pathname)
      : extFromMime(item.mime) || extFromDataUrl(item.url) || DEFAULT_EXT[item.type] || 'bin';
    const it = Object.assign({ pageTitle: pageTitle || '' }, item);
    return sanitizeFilename(pickBaseName(it)) + '.' + ext;
  }

  function splitFilename(filename) {
    const name = String(filename || '');
    const m = /^(.*)\.([a-z0-9]{1,5})$/i.exec(name);
    return m ? { base: m[1], ext: m[2].toLowerCase() } : { base: name, ext: '' };
  }

  function formatDuration(sec) {
    if (!sec || !(sec > 0)) return '';
    sec = Math.round(sec);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = String(sec % 60).padStart(2, '0');
    return h ? h + ':' + String(m).padStart(2, '0') + ':' + s : m + ':' + s;
  }

  function formatBytes(n) {
    if (!n || n < 0) return '';
    const units = ['Б', 'КБ', 'МБ', 'ГБ'];
    let i = 0;
    let v = n;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return (i ? v.toFixed(v < 10 ? 1 : 0).replace('.', ',') : String(v)) + ' ' + units[i];
  }

  // Объединяет результаты фреймов: элементы важнее ссылок, ссылки — подгруженных ресурсов;
  // дубликаты по URL отбрасываются. Назначает каждому элементу стабильный id.
  function mergeFrameResults(frames) {
    const all = [];
    let ord = 0;
    for (const f of frames) {
      for (const it of f.items || []) {
        all.push(Object.assign({}, it, {
          frameId: f.frameId,
          frameOrigin: f.origin || '',
          pageTitle: f.pageTitle || '',
          _ord: ord++
        }));
      }
    }
    all.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || a._ord - b._ord);

    const seen = new Set();
    const out = [];
    for (const it of all) {
      if (seen.has(it.url)) continue;
      seen.add(it.url);
      delete it._ord;
      out.push(it);
    }

    out.sort((a, b) =>
      TYPE_RANK[a.type] - TYPE_RANK[b.type] ||
      KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
      (a.hidden ? 1 : 0) - (b.hidden ? 1 : 0) ||
      a.frameId - b.frameId);
    out.forEach((it, i) => { it.id = String(i); });
    return out;
  }

  root.MediaKit = {
    EXT_BY_MIME: EXT_BY_MIME,
    DEFAULT_EXT: DEFAULT_EXT,
    parseUrl: parseUrl,
    extOf: extOf,
    typeOfExt: typeOfExt,
    extFromMime: extFromMime,
    extFromDataUrl: extFromDataUrl,
    hostOf: hostOf,
    baseNameOf: baseNameOf,
    isCryptic: isCryptic,
    sanitizeFilename: sanitizeFilename,
    buildFilename: buildFilename,
    splitFilename: splitFilename,
    formatDuration: formatDuration,
    formatBytes: formatBytes,
    mergeFrameResults: mergeFrameResults
  };
})(globalThis);
