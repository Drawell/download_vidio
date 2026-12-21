#!/usr/bin/env python3
"""Сквозной тест расширения в реальном Chrome (headless).

Собирает две тестовые копии расширения — с правами только на свой источник (как даёт
activeTab) и на оба источника, — поднимает локальный сервер со страницей-песочницей
(tests/fixtures) и через DevTools Protocol проверяет поиск и скачивание: обычные файлы,
фреймы, blob:, data:, MediaSource, HLS-сегменты и повтор через страницу, когда сервер
требует Referer. Нужны только Python 3 и установленный Chrome/Chromium.

Запуск:  python3 tests/e2e.py [--chrome /путь/к/chrome]
"""
import argparse
import base64
import hashlib
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIXTURES = os.path.join(ROOT, 'tests', 'fixtures')
EXT_FILES = ['manifest.json', 'background.js', 'common', 'content', 'popup', 'icons']
MEDIA_SIZE = 64 * 1024
DATA_WAV = base64.b64decode('UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=')
CONTENT_TYPES = {
    '.html': 'text/html; charset=utf-8', '.mp4': 'video/mp4', '.webm': 'video/webm',
    '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.m3u8': 'application/vnd.apple.mpegurl',
    '.ts': 'video/mp2t', '.pdf': 'application/pdf'
}

FAILURES = []
CHROME_PROC = None


def check(cond, name, detail=''):
    ok = bool(cond)
    print('  %s %s%s' % ('\033[32mok  \033[0m' if ok else '\033[31mFAIL\033[0m', name,
                        '' if ok or not detail else ' — ' + str(detail)[:300]))
    if not ok:
        FAILURES.append(name)
    return ok


def wait_until(fn, what, timeout=20):
    deadline = time.time() + timeout
    while time.time() < deadline:
        value = fn()
        if value:
            return value
        time.sleep(0.2)
    raise TimeoutError('не дождались: ' + what)


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


# ---------------------------------------------------------------- WebSocket (клиент CDP)

class WS:
    def __init__(self, url):
        u = urllib.parse.urlsplit(url)
        self.sock = socket.create_connection((u.hostname, u.port), timeout=30)
        key = base64.b64encode(os.urandom(16)).decode()
        request = (
            'GET %s HTTP/1.1\r\nHost: %s:%s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
            'Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n'
        ) % (u.path, u.hostname, u.port, key)
        self.sock.sendall(request.encode())
        self.buf = b''
        head, self.buf = self._read_until(b'\r\n\r\n').split(b'\r\n\r\n', 1)
        if b' 101 ' not in head.split(b'\r\n')[0]:
            raise RuntimeError('handshake: ' + head.decode(errors='replace'))
        self.msg_id = 0

    def _read_until(self, marker):
        while marker not in self.buf:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError('соединение закрыто')
            self.buf += chunk
        data, self.buf = self.buf.split(marker, 1)
        return data + marker

    def _exact(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(max(65536, n - len(self.buf)))
            if not chunk:
                raise RuntimeError('соединение закрыто')
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def _send_frame(self, opcode, data):
        mask = os.urandom(4)
        n = len(data)
        head = bytearray([0x80 | opcode])
        if n < 126:
            head.append(0x80 | n)
        elif n < 65536:
            head.append(0x80 | 126)
            head += struct.pack('>H', n)
        else:
            head.append(0x80 | 127)
            head += struct.pack('>Q', n)
        head += mask
        self.sock.sendall(bytes(head) + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def _recv_message(self):
        message = b''
        while True:
            b1, b2 = self._exact(2)
            n = b2 & 0x7f
            if n == 126:
                n = struct.unpack('>H', self._exact(2))[0]
            elif n == 127:
                n = struct.unpack('>Q', self._exact(8))[0]
            payload = self._exact(n)
            opcode = b1 & 0x0f
            if opcode == 0x8:
                raise RuntimeError('закрыто другой стороной')
            if opcode == 0x9:  # ping → pong
                self._send_frame(0xA, payload)
                continue
            if opcode == 0xA:
                continue
            message += payload
            if b1 & 0x80:
                return message.decode('utf-8', 'replace')

    def call(self, method, params=None):
        self.msg_id += 1
        self._send_frame(0x1, json.dumps({'id': self.msg_id, 'method': method, 'params': params or {}}).encode())
        while True:
            msg = json.loads(self._recv_message())
            if msg.get('id') != self.msg_id:
                continue
            if 'error' in msg:
                raise RuntimeError('%s: %s' % (method, msg['error']))
            return msg.get('result', {})


def evaluate(ws, expression):
    result = ws.call('Runtime.evaluate', {'expression': expression, 'awaitPromise': True, 'returnByValue': True})
    if 'exceptionDetails' in result:
        raise RuntimeError(result['exceptionDetails'].get('text', '') + ' ' +
                           json.dumps(result['exceptionDetails'].get('exception', {}), ensure_ascii=False))
    return result.get('result', {}).get('value')


def send(tab, message):
    return tab.eval('chrome.runtime.sendMessage(%s)' % json.dumps(message, ensure_ascii=False))


# ---------------------------------------------------------------- тестовый сервер

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        server = self.server
        path = urllib.parse.urlsplit(self.path).path
        # «Защищённые» файлы (…-protected/…) отдаются только с Referer страницы-песочницы
        if '-protected/' in path and \
                not self.headers.get('Referer', '').startswith('http://127.0.0.1:%d/' % server.page_port):
            return self._reply(b'forbidden', 403, 'text/plain')
        full = os.path.realpath(os.path.join(server.root, path.lstrip('/')))
        if not full.startswith(os.path.realpath(server.root) + os.sep) or not os.path.isfile(full):
            return self._reply(b'not found', 404, 'text/plain')
        with open(full, 'rb') as f:
            body = f.read()
        if path == '/page.html':
            body = body.replace(b'__CROSS_PORT__', str(server.cross_port).encode())
        self._reply(body, 200, CONTENT_TYPES.get(os.path.splitext(full)[1].lower(), 'application/octet-stream'))

    def _reply(self, body, status, ctype):
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)


def serve(root, port, cross_port, page_port):
    server = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    server.root, server.cross_port, server.page_port = root, cross_port, page_port
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def make_site(root):
    shutil.copytree(FIXTURES, root)

    def write(rel, data):
        full = os.path.join(root, rel)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, 'wb') as f:
            f.write(data)

    for name in ['episode-05', 'alternate', 'sound', 'manual-download', 'index', 'og-trailer',
                 'blob-clip', 'shadow-video', 'blank-audio', 'cross-video']:
        ext = '.mp3' if name in ('sound', 'blank-audio') else '.mp4'
        write('media/' + name + ext, os.urandom(MEDIA_SIZE))
    write('media/alternate.webm', os.urandom(MEDIA_SIZE))
    write('media/frame-audio.ogg', os.urandom(MEDIA_SIZE))
    write('referer-protected/secret.mp4', os.urandom(MEDIA_SIZE))
    write('cors-protected/secret.mp4', os.urandom(MEDIA_SIZE))
    playlist = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n'
    playlist += ''.join('#EXTINF:10.0,\nseg-%d.ts\n' % i for i in range(10)) + '#EXT-X-ENDLIST\n'
    write('stream/master.m3u8', playlist.encode())
    for i in range(10):
        write('stream/seg-%d.ts' % i, os.urandom(1024))
        write('stream/fmp4-%d.mp4' % i, os.urandom(1024))
        write('music/track-%d.mp3' % i, os.urandom(1024))
    write('files/document.pdf', b'%PDF-1.4 test')


def make_build(dest, host_patterns):
    """Копия расширения с host_permissions: имитирует, что пользователь уже открыл попап."""
    os.makedirs(dest)
    for name in EXT_FILES:
        src = os.path.join(ROOT, name)
        target = os.path.join(dest, name)
        if os.path.isdir(src):
            shutil.copytree(src, target)
        else:
            shutil.copy2(src, target)
    with open(os.path.join(dest, 'manifest.json'), encoding='utf-8') as f:
        manifest = json.load(f)
    manifest['host_permissions'] = host_patterns
    with open(os.path.join(dest, 'manifest.json'), 'w', encoding='utf-8') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)


def extension_id(path):
    digest = hashlib.sha256(os.path.abspath(path).encode('utf-8')).hexdigest()[:32]
    return ''.join(chr(ord('a') + int(c, 16)) for c in digest)


def launch_chrome(chrome, builds, profile, port, extra=()):
    log_path = os.path.join(os.path.dirname(profile), 'chrome.log')
    log = open(log_path, 'ab')
    cmd = [chrome, '--headless=new', '--remote-debugging-port=%d' % port, '--user-data-dir=' + profile,
           '--load-extension=' + ','.join(builds), '--no-first-run', '--no-default-browser-check',
           '--disable-sync', '--disable-background-networking', '--disable-component-update',
           '--disable-default-apps', '--mute-audio', '--window-size=1200,800', *extra, 'about:blank']
    proc = subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT)
    global CHROME_PROC
    CHROME_PROC = proc
    deadline = time.time() + 30
    while time.time() < deadline:
        try:
            with urllib.request.urlopen('http://127.0.0.1:%d/json/version' % port, timeout=1) as r:
                return proc, json.load(r)
        except Exception:
            if proc.poll() is not None:
                raise RuntimeError('Chrome завершился с кодом %s, журнал: %s' % (proc.returncode, log_path))
            time.sleep(0.2)
    proc.kill()
    raise RuntimeError('Chrome не открыл DevTools за 30 с, журнал: ' + log_path)


class Tab:
    def __init__(self, browser, http_port, url):
        self.target_id = browser.call('Target.createTarget', {'url': url})['targetId']
        info = wait_until(lambda: self._info(http_port), 'вкладка ' + url)
        self.ws = WS(info['webSocketDebuggerUrl'])

    def _info(self, http_port):
        with urllib.request.urlopen('http://127.0.0.1:%d/json/list' % http_port) as r:
            return next((t for t in json.load(r) if t.get('id') == self.target_id), None)

    def eval(self, expression):
        return evaluate(self.ws, expression)

    def wait_ready(self):
        wait_until(lambda: self.eval('document.readyState === "complete" && window.__fixturesReady === true'),
                   'страница-песочница')


# ---------------------------------------------------------------- сценарий

def scan(popup, tab_id):
    result = send(popup, {'type': 'SCAN', 'tabId': tab_id})
    if not result or result.get('error'):
        raise RuntimeError('SCAN: %s' % (result or {}).get('error'))
    return result


def download(popup, tab_id, item, title='Вкладка'):
    return send(popup, {'type': 'DOWNLOAD', 'item': item, 'tabId': tab_id, 'pageTitle': title})


def tab_ids(popup, page_url):
    return popup.eval('chrome.tabs.query({url: %s}).then(t => t.map(x => x.id))' % json.dumps(page_url))


def download_state(popup, download_id):
    return popup.eval('chrome.downloads.search({id: %d}).then(r => r[0] && r[0].state)' % download_id)


def wait_file(downloads_dir, name):
    return wait_until(lambda: os.path.join(downloads_dir, name)
                      if os.path.exists(os.path.join(downloads_dir, name)) else None, 'файл ' + name)


def find_download(popup, filename):
    pattern = json.dumps(filename.replace(r'.', r'\.').replace('?', r'\?') + '$')
    return popup.eval('chrome.downloads.search({filenameRegex: %s, limit: 1}).then(r => r[0] && r[0].state)' % pattern)


def write_profile(profile, downloads_dir):
    """Обычные настройки загрузок профиля: настоящий путь определения имени файла,
    а не переопределение DevTools, которое подменяет имя своим."""
    os.makedirs(os.path.join(profile, 'Default'))
    with open(os.path.join(profile, 'Default', 'Preferences'), 'w', encoding='utf-8') as f:
        json.dump({'download': {'default_directory': downloads_dir, 'prompt_for_download': False},
                   'savefile': {'default_directory': downloads_dir}}, f)


def run(args, tmp):
    port_a, port_b, port_dbg = free_port(), free_port(), free_port()
    origin_a, origin_b = 'http://127.0.0.1:%d' % port_a, 'http://127.0.0.1:%d' % port_b
    page_url = origin_a + '/page.html'
    downloads_dir = os.path.join(tmp, 'downloads')
    os.makedirs(downloads_dir)

    www = os.path.join(tmp, 'www')
    make_site(www)
    serve(www, port_a, port_b, port_a)
    serve(www, port_b, port_b, port_a)
    build_a, build_b = os.path.join(tmp, 'build-a'), os.path.join(tmp, 'build-b')
    make_build(build_a, [origin_a + '/*'])
    make_build(build_b, [origin_a + '/*', origin_b + '/*'])
    profile = os.path.join(tmp, 'profile')
    write_profile(profile, downloads_dir)

    try:
        proc, version = launch_chrome(args.chrome, [build_a, build_b], profile, port_dbg)
    except RuntimeError:
        proc, version = launch_chrome(args.chrome, [build_a, build_b], profile, port_dbg, extra=('--no-sandbox',))
    browser = WS(version['webSocketDebuggerUrl'])
    print('Chrome %s' % version.get('Browser'))

    # Попапы открываются первыми: последняя открытая вкладка становится активной, и страница
    # должна быть активной — скрытым вкладкам браузер не отдаёт resource timing и не рисует их.
    popup_a = open_popup(browser, port_dbg, build_a)
    popup_b = open_popup(browser, port_dbg, build_b)
    page = Tab(browser, port_dbg, page_url)
    page.wait_ready()
    check(page.eval('document.visibilityState') == 'visible', 'страница-песочница активна')
    known = set(wait_until(lambda: tab_ids(popup_a, page_url), 'id вкладки страницы'))
    tab_a = next(iter(known))

    print('\n[1] Общие помощники (common.js)')
    mk = lambda expr: popup_a.eval('MediaKit.%s' % expr)

    def expect_value(expr, expected, name):
        actual = mk(expr)
        return check(actual == expected, name, actual)

    expect_value('buildFilename({url:"https://cdn.example.com/media/episode-05.mp4", type:"video"}, "T")', 'episode-05.mp4',
                 'имя файла берётся из адреса')
    expect_value('buildFilename({url:"https://cdn.example.com/media/index.mp4", type:"video", title:"Мой ролик"}, "T")', 'Мой ролик.mp4',
                 'безымянной ссылке даётся подпись')
    expect_value('buildFilename({url:"https://cdn.example.com/get/8f3a1c9b2d7e4f6a", type:"video", pageTitle:"Страница"}, "Вкладка")',
                 'Страница.mp4', 'хэш в адресе заменяется заголовком')
    expect_value('buildFilename({url:"blob:https://x/abc", type:"audio", mime:"audio/ogg", title:"Песня"}, "T")', 'Песня.ogg',
                 'расширение blob: из MIME')
    expect_value('buildFilename({url:"data:audio/wav;base64,AAAA", type:"audio"}, "T")', 'T.wav',
                 'расширение data: из MIME')
    expect_value('sanitizeFilename("  a/b:c*d?e\\"f<g>h|i.  ")', 'a b c d e f g h i', 'sanitizeFilename: запрещённые символы')
    expect_value('sanitizeFilename("..")', 'media', 'sanitizeFilename: пустое имя')
    expect_value('sanitizeFilename("CON")', '_CON', 'sanitizeFilename: зарезервированное имя')
    check(len(mk('sanitizeFilename("ё".repeat(300))').encode()) <= 180, 'sanitizeFilename: лимит в байтах')
    expect_value('formatDuration(3725)', '1:02:05', 'formatDuration')
    expect_value('formatBytes(1536)', '1,5 КБ', 'formatBytes')
    merged = mk('mergeFrameResults([{frameId:0,pageTitle:"P",items:[{url:"u1",kind:"resource",type:"video"},'
               '{url:"u2",kind:"element",type:"audio"}]},{frameId:5,items:[{url:"u1",kind:"element",type:"video",title:"t"},'
               '{url:"u3",kind:"element",type:"video"}]}])')
    check([i['url'] for i in merged] == ['u1', 'u3', 'u2'] and merged[0]['title'] == 't' and merged[0]['frameId'] == 5
          and [i['id'] for i in merged] == ['0', '1', '2'],
          'mergeFrameResults: видео раньше аудио, элемент важнее ресурса, без дублей, с id', merged)

    print('\n[2] Поиск: доступны только свой источник и свои фреймы (как с activeTab)')
    res_a = scan(popup_a, tab_a)
    items = {it['url']: it for it in res_a['items']}

    def expect(path, **fields):
        item = items.get(origin_a + path)
        bad = {k: (item or {}).get(k) for k, f in fields.items() if not item or item.get(k) != f}
        return check(item and not bad, 'найден ' + path, bad or 'отсутствует')

    expect('/media/episode-05.mp4', kind='element', type='video', title='Серия 5', frameId=0)
    expect('/media/alternate.webm', kind='element', mime='video/webm')
    expect('/media/alternate.mp4', kind='element', mime='video/mp4')
    expect('/media/sound.mp3', kind='element', type='audio')
    expect('/media/shadow-video.mp4', kind='element')
    expect('/media/manual-download.mp4', kind='link', title='Скачать ролик')
    expect('/media/index.mp4', kind='link')
    expect('/media/og-trailer.mp4', kind='link', title='OG: Трейлер')
    expect('/stream/master.m3u8', type='stream')
    frame_audio = items.get(origin_a + '/media/frame-audio.ogg')
    check(frame_audio and frame_audio['frameId'] != 0 and frame_audio['frameOrigin'] == origin_a,
          'найдено аудио во вложенном фрейме', frame_audio)
    blank_audio = items.get(origin_a + '/media/blank-audio.mp3')
    check(blank_audio and blank_audio['frameId'] != 0, 'найдено аудио в about:blank-фрейме', blank_audio or res_a.get('framesSkipped'))
    check(not any('cross-video' in u for u in items) and res_a.get('framesSkipped') == 1,
          'чужой фрейм пропущен и посчитан', res_a.get('framesSkipped'))
    check(not any('/files/document.pdf' in u for u in items), 'pdf не попал в список')
    blobs = [items[u] for u in items if u.startswith('blob:')]
    files = [b for b in blobs if b['downloadable']]
    check(len(files) == 1 and files[0]['title'] == 'Ролик из blob' and files[0]['mime'] == 'video/mp4',
          'найден blob-файл (скачивается), MIME определён', blobs)
    mse = [b for b in blobs if not b['downloadable']]
    check(len(mse) == 1 and mse[0]['reason'] == 'mediasource' and mse[0]['type'] == 'video', 'MediaSource помечен как нескачиваемый', mse)
    data_items = [items[u] for u in items if u.startswith('data:')]
    check(len(data_items) == 1 and data_items[0]['mime'] == 'audio/wav' and data_items[0]['type'] == 'audio', 'найден data:-аудио', data_items)
    segs = {it['ext']: it for it in res_a['items'] if it['kind'] == 'segments'}
    check(segs.get('ts', {}).get('count') == 10 and segs.get('mp4', {}).get('count') == 10 and
          not any('/stream/seg-' in u or '/stream/fmp4-' in u for u in items),
          'HLS-сегменты свёрнуты в две группы (ts, mp4)', segs)
    check(sum(1 for u in items if '/music/track-' in u) == 10, '10 отдельных mp3 без плейлиста не свёрнуты в сегменты',
          [u for u in items if '/music/' in u])
    check(items.get(origin_a + '/media/blob-clip.mp4', {}).get('kind') == 'resource', 'исходный файл blob-видео найден в ресурсах')

    print('\n[3] Скачивание через chrome.downloads')
    d = download(popup_a, tab_a, items[origin_a + '/media/episode-05.mp4'])
    check(d.get('filename') == 'episode-05.mp4' and d.get('method') == 'browser', 'episode-05.mp4 → имя из адреса', d)
    check(wait_until(lambda: download_state(popup_a, d['downloadId']) == 'complete', 'загрузка episode-05.mp4'),
          'episode-05.mp4 скачан', download_state(popup_a, d['downloadId']))
    check(os.path.getsize(wait_file(downloads_dir, 'episode-05.mp4')) == MEDIA_SIZE, 'episode-05.mp4: размер совпадает')
    d = download(popup_a, tab_a, items[origin_a + '/media/index.mp4'])
    check(d.get('filename') == 'generic link.mp4', 'index.mp4 → имя из текста ссылки', d)
    d = download(popup_a, tab_a, items[origin_a + '/stream/master.m3u8'])
    check(d.get('filename', '').endswith('.m3u8'), 'плейлист скачан с расширением .m3u8', d)
    playlist = wait_file(downloads_dir, d['filename'])
    check(open(playlist, 'rb').read().startswith(b'#EXTM3U'), 'm3u8: содержимое — плейлист')
    bad = download(popup_a, tab_a, mse[0])
    check(bad.get('error') and 'Stream' in bad['error'], 'MediaSource не отдаётся как файл', bad)

    print('\n[4] Попап: кнопка поиска, список, кнопка на каждый элемент')
    popup_a.eval('location.reload()')
    wait_until(lambda: popup_a.eval('document.querySelector(".btn--lg") && document.querySelector(".btn--lg").textContent'),
               'кнопка «Найти»')
    check(popup_a.eval('document.querySelectorAll(".item").length') == 0, 'до нажатия список пуст')
    popup_a.eval('document.querySelector(".btn--lg").click()')
    wait_until(lambda: popup_a.eval('document.querySelectorAll(".item").length') == len(res_a['items']), 'список в попапе')
    check(popup_a.eval('document.querySelector(".header__count").textContent') == 'Найдено: %d' % len(res_a['items']),
          'счётчик найденного')
    check(popup_a.eval('document.querySelector(".notice") && document.querySelector(".notice").textContent').find('Разрешить доступ') >= 0,
          'предложение дать доступ к чужим фреймам')
    disabled = popup_a.eval('[...document.querySelectorAll(".item")].filter(r => r.querySelector(".item__download").disabled).length')
    check(disabled == len(res_a['items']) - sum(1 for i in res_a['items'] if i.get('downloadable')), 'кнопки выключены только у нескачиваемых', disabled)
    row = '[...document.querySelectorAll(".item")].find(r => r.querySelector(".item__title").title.endsWith("/media/sound.mp3"))'
    popup_a.eval(row + '.querySelector(".item__download").click()')
    status = wait_until(lambda: popup_a.eval('(() => { const s = %s.querySelector(".item__status").textContent;'
                                             ' return /^(Скачано|Не удалось|Отменено)/.test(s) ? s : ""; })()' % row),
                        'статус sound.mp3')
    check(status == 'Скачано ✓', 'звук скачан кнопкой из попапа', status)
    check(os.path.getsize(wait_file(downloads_dir, 'sound.mp3')) == MEDIA_SIZE, 'sound.mp3: размер совпадает')
    popup_a.eval('location.reload()')
    wait_until(lambda: popup_a.eval('document.querySelectorAll(".item").length') == len(res_a['items']), 'список из кэша')
    check(popup_a.eval('document.querySelector(".header__count").textContent') == 'Найдено: %d' % len(res_a['items']),
          'после переоткрытия список берётся из кэша без поиска')

    print('\n[5] Поиск с доступом ко всем сайтам (необязательное разрешение)')
    res_b = scan(popup_b, tab_a)
    cross = next((it for it in res_b['items'] if 'cross-video' in it['url']), None)
    check(cross and cross['frameOrigin'] == origin_b and cross['frameId'] != 0 and res_b.get('framesSkipped') == 0,
          'найдено видео в чужом фрейме', cross or res_b.get('framesSkipped'))

    def new_page_tab():
        """Открывает ещё одну копию страницы-песочницы: у неё свой id и своя квота загрузок."""
        Tab(browser, port_dbg, page_url).wait_ready()
        new = wait_until(lambda: set(tab_ids(popup_a, page_url)) - known, 'id новой вкладки')
        known.update(new)
        return next(iter(new))

    print('\n[6] Скачивание blob: из страницы')
    tab2 = new_page_tab()
    res2 = scan(popup_a, tab2)
    blob_item = next(i for i in res2['items'] if i['url'].startswith('blob:') and i['downloadable'])
    d = download(popup_a, tab2, blob_item)
    check(d.get('method') == 'page' and d.get('filename') == 'Ролик из blob.mp4', 'blob → имя и расширение по MIME', d)
    check(wait_until(lambda: find_download(popup_a, d['filename']) == 'complete', 'загрузка blob'), 'blob-файл скачан',
          find_download(popup_a, d['filename']))
    check(os.path.getsize(wait_file(downloads_dir, 'Ролик из blob.mp4')) == MEDIA_SIZE, 'blob-файл: размер совпадает')

    print('\n[7] Скачивание data: из страницы')
    tab3 = new_page_tab()
    data_item = next(i for i in scan(popup_a, tab3)['items'] if i['url'].startswith('data:'))
    d = download(popup_a, tab3, data_item)
    check(d.get('method') == 'page' and d.get('filename') == 'Тестовая страница — Серия 5.wav', 'data: → имя из заголовка, расширение .wav', d)
    check(wait_until(lambda: find_download(popup_a, d['filename']) == 'complete', 'загрузка data:'), 'data:-файл скачан',
          find_download(popup_a, d['filename']))
    check(os.path.getsize(wait_file(downloads_dir, d['filename'])) == len(DATA_WAV), 'data:-файл: размер совпадает')

    print('\n[8] Сервер требует Referer: повтор через страницу')
    tab4 = new_page_tab()
    secret = next(i for i in scan(popup_a, tab4)['items'] if 'referer-protected' in i['url'])
    d = download(popup_a, tab4, secret)
    state = wait_until(lambda: download_state(popup_a, d['downloadId']) not in ('in_progress', None), 'загрузка secret.mp4')
    name = d['filename']
    if state == 'complete':
        print('  info  Chrome сам прислал Referer — повтор не понадобился')
        check(os.path.getsize(wait_file(downloads_dir, name)) == MEDIA_SIZE, 'secret.mp4 скачан напрямую')
    else:
        print('  info  браузерная загрузка сорвалась (%s) — ждём повтор из страницы' % popup_a.eval(
            'chrome.downloads.search({id:%d}).then(r => r[0].error)' % d['downloadId']))
        check(wait_until(lambda: find_download(popup_a, name) == 'complete', 'повтор через страницы'),
              'после ошибки загрузка повторена из страницы', find_download(popup_a, name))
        check(os.path.getsize(wait_file(downloads_dir, name)) == MEDIA_SIZE, 'secret.mp4: размер совпадает')

    print('\n[9] Повтор из страницы упирается в CORS: ошибка вместо перехода на файл')
    tab5 = new_page_tab()
    cors = next(i for i in scan(popup_a, tab5)['items'] if 'cors-protected' in i['url'])
    d = download(popup_a, tab5, cors)
    wait_until(lambda: download_state(popup_a, d['downloadId']) == 'interrupted', 'срыв браузерной загрузки')
    time.sleep(2)  # worker успевает попробовать повтор и отказаться
    check(popup_a.eval('chrome.tabs.get(%d).then(t => t.url)' % tab5) == page_url, 'вкладка осталась на странице, а не ушла на файл')
    states = popup_a.eval('chrome.downloads.search({url: %s}).then(r => r.map(x => x.state + (x.error ? ":" + x.error : "")))'
                          % json.dumps(cors['url']))
    check(states and all(s.startswith('interrupted') for s in states), 'файл с чужого источника не сохранён', states)

    browser.call('Browser.close')


def open_popup(browser, http_port, build):
    url = 'chrome-extension://%s/popup/popup.html' % extension_id(build)
    last = None
    for _ in range(40):
        tab = Tab(browser, http_port, url)
        last = tab
        try:
            if wait_until(lambda: tab.eval('document.title') == 'Видео и аудио на странице', 'попап', timeout=5):
                return tab
        except TimeoutError:
            pass
        time.sleep(0.25)
    raise RuntimeError('попап не открылся: %s — %s' % (url, last.eval('document.documentElement.outerHTML.slice(0, 300)')))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--chrome', default=os.environ.get('CHROME_PATH', 'google-chrome'))
    args = parser.parse_args()
    tmp = tempfile.mkdtemp(prefix='media-e2e-')
    try:
        run(args, tmp)
    except Exception as e:
        FAILURES.append(str(e))
        print('\nОШИБКА: %s' % e)
    finally:
        if CHROME_PROC and CHROME_PROC.poll() is None:
            CHROME_PROC.kill()
            CHROME_PROC.wait(timeout=10)
    if FAILURES:
        print('\nПровалено: %d\n  - %s\nКаталог теста сохранён: %s' % (len(FAILURES), '\n  - '.join(FAILURES), tmp))
        sys.exit(1)
    shutil.rmtree(tmp, ignore_errors=True)
    print('\nВсе проверки пройдены.')
    sys.exit(0)


if __name__ == '__main__':
    main()
