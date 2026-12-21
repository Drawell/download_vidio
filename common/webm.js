/*
 * Работает с WebM, который пишет MediaRecorder: тот не указывает длительность в метаданных,
 * и плееры показывают «неизвестно» или бесконечность. withDuration() дописывает её.
 * Обычный скрипт: подключается и к попапу, и впрыскивается в страницу перед content/record.js.
 */
(function (root) {
  'use strict';

  const ID = {
    ebml: 0x1a45dfa3,
    segment: 0x18538067,
    info: 0x1549a966,
    cluster: 0x1f43b675,
    timestampScale: 0x2ad7b1,
    duration: 0x4489
  };
  const HEAD_BYTES = 1 << 20; // Info всегда в начале файла; за первым кластером её уже не бывает

  // Читает EBML-поле (идентификатор или размер) в позиции pos. maxLen — максимум байтов поля.
  function vint(bytes, pos, maxLen) {
    if (pos >= bytes.length) return null;
    const first = bytes[pos];
    let len = 1;
    while (len <= maxLen && !(first & (0x80 >> (len - 1)))) len++;
    if (len > maxLen || pos + len > bytes.length) return null;
    let value = first & (0xff >> len);
    let allOnes = value === 0xff >> len;
    for (let i = 1; i < len; i++) {
      value = value * 256 + bytes[pos + i];
      if (bytes[pos + i] !== 0xff) allOnes = false;
    }
    return { value: value, size: len, unknown: allOnes };
  }

  // Описывает элемент в позиции pos: где начинается тело и где элемент заканчивается
  // (-1, если размер не определён — так MediaRecorder пишет Segment).
  function element(bytes, pos) {
    const id = vint(bytes, pos, 4);
    const size = id && vint(bytes, pos + id.size, 8);
    if (!id || !size) return null;
    const body = pos + id.size + size.size;
    return { id: id.value, body: body, end: size.unknown ? -1 : body + size.value };
  }

  // Ищет Info внутри Segment и разбирает его поля.
  function findInfo(bytes) {
    let pos = 0;
    while (pos < bytes.length) {
      const el = element(bytes, pos);
      if (!el) return null;
      if (el.id === ID.segment) {
        pos = el.body;
        continue;
      }
      if (el.id === ID.cluster) return null;
      if (el.id === ID.info) {
        if (el.end < 0 || el.end > bytes.length) return null;
        const info = { start: pos, end: el.end, timestampScale: 1000000, children: [] };
        let p = el.body;
        while (p < el.end) {
          const child = element(bytes, p);
          if (!child || child.end < 0 || child.end > el.end) return null;
          if (child.id === ID.timestampScale) {
            let scale = 0;
            for (let i = child.body; i < child.end; i++) scale = scale * 256 + bytes[i];
            info.timestampScale = scale || 1000000;
          } else if (child.id !== ID.duration) {
            info.children.push([p, child.end]);
          }
          p = child.end;
        }
        return info;
      }
      if (el.end < 0) return null;
      pos = el.end;
    }
    return null;
  }

  // Собирает элемент Info заново: прежние поля плюс Duration (8-байтовое число с плавающей точкой).
  function buildInfo(bytes, info, durationMs) {
    const kept = info.children.reduce((n, range) => n + (range[1] - range[0]), 0);
    const payloadLength = kept + 11; // Duration: 2 байта идентификатор, 1 байт размер, 8 байт значение
    const out = new Uint8Array(12 + payloadLength);
    out.set([0x15, 0x49, 0xa9, 0x66, 0x01]); // идентификатор Info и маркер 8-байтового размера
    const view = new DataView(out.buffer);
    view.setUint32(8, payloadLength, false); // младшие 4 из 7 байтов размера; старшие уже нули
    let offset = 12;
    for (const range of info.children) {
      out.set(bytes.subarray(range[0], range[1]), offset);
      offset += range[1] - range[0];
    }
    out[offset] = 0x44;
    out[offset + 1] = 0x89;
    out[offset + 2] = 0x88;
    view.setFloat64(offset + 3, durationMs * 1000000 / info.timestampScale, false);
    return out;
  }

  // Возвращает копию blob с указанной длительностью; если разобрать файл не удалось — исходный blob.
  async function withDuration(blob, durationMs) {
    if (!blob || !(blob.size > 0) || !(durationMs > 0)) return blob;
    const bytes = new Uint8Array(await blob.slice(0, HEAD_BYTES).arrayBuffer());
    if (bytes[0] !== 0x1a || bytes[1] !== 0x45) return blob;
    const info = findInfo(bytes);
    if (!info) return blob;
    return new Blob([blob.slice(0, info.start), buildInfo(bytes, info, durationMs), blob.slice(info.end)], { type: blob.type });
  }

  root.MediaWebM = { withDuration: withDuration };
})(globalThis);
