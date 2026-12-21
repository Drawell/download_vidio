/*
 * Запись воспроизведения в реальном времени (YouTube и любой другой плеер на странице).
 * Фоновый worker впрыскивает этот файл в изолированный мир вкладки после common/webm.js, когда
 * пользователь нажал «Записать»; параметры лежат в globalThis.__mkRecord. Последнее выражение —
 * Promise, который разрешается, когда файл передан расширению (или произошла ошибка).
 *
 * Как это работает:
 *   - видео отматывается к началу и проигрывается в обычном темпе; видеодорожку даёт
 *     captureStream(), звуковую — отвод элемента в WebAudio (в колонках тишина, в записи звук);
 *   - MediaRecorder кодирует видео (VP9 или VP8) и звук (Opus) в WebM;
 *   - готовый Blob через страницу-посредник (relay/relay.html) уходит фоновому worker'у,
 *     тот сохраняет его обычной загрузкой браузера.
 */
(async () => {
  'use strict';

  const params = globalThis.__mkRecord;
  if (!params) return { error: 'Нет параметров записи' };
  const api = globalThis.chrome;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = (target, event, ms) => new Promise((resolve) => {
    const timer = setTimeout(() => { target.removeEventListener(event, onEvent); resolve(false); }, ms);
    const onEvent = () => { clearTimeout(timer); resolve(true); };
    target.addEventListener(event, onEvent, { once: true });
  });
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const report = (state, extra) => {
    if (!api || !api.runtime) return Promise.resolve();
    return api.runtime.sendMessage(Object.assign({ type: 'YT_PROGRESS', jobId: params.jobId, state: state }, extra || {}))
      .catch(() => {});
  };

  function pickMime(hasVideo) {
    const candidates = hasVideo
      ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus']
      : ['audio/webm;codecs=opus'];
    return candidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
  }

  // Отводит звук элемента в WebAudio: в колонках ничего не звучит, а дорожка для записи полноценная.
  // Источник создаётся, только когда AudioContext уже работает: после createMediaElementSource
  // звук элемента навсегда идёт через граф, и «замороженный» контекст оставил бы плеер немым.
  async function createTap(video) {
    const silent = { ok: false, restore() {} };
    try {
      let tap = globalThis.__mkTap;
      if (!tap) {
        const ctx = new AudioContext();
        if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
        if (ctx.state !== 'running') { ctx.close().catch(() => {}); return silent; }
        const source = ctx.createMediaElementSource(video);
        const dest = ctx.createMediaStreamDestination();
        source.connect(dest);
        tap = globalThis.__mkTap = { ctx: ctx, source: source, dest: dest };
      }
      if (tap.ctx.state === 'suspended') await tap.ctx.resume().catch(() => {});
      if (tap.ctx.state !== 'running') return silent;
      try { tap.source.disconnect(tap.ctx.destination); } catch (e) { /* и так не был подключён */ }
      return {
        ok: true,
        track: tap.dest.stream.getAudioTracks()[0],
        restore() { try { tap.source.connect(tap.ctx.destination); } catch (e) { /* ignore */ } }
      };
    } catch (e) {
      return silent;
    }
  }

  // Отдаёт файл через страницу-посредник; ответ приходит сообщением window.postMessage.
  function sendToRelay(blob, durationMs) {
    return new Promise((resolve) => {
      if (!api || !api.runtime || !api.runtime.getURL) return resolve({ ok: false });
      let frame = document.getElementById('media-kit-relay');
      if (!frame) {
        frame = document.createElement('iframe');
        frame.id = 'media-kit-relay';
        frame.src = api.runtime.getURL('relay/relay.html');
        frame.style.cssText = 'width:0;height:0;border:0;position:fixed;left:-9999px';
        document.documentElement.appendChild(frame);
      }
      const cleanup = () => { window.removeEventListener('message', onMessage); clearTimeout(timer); };
      const timer = setTimeout(() => { cleanup(); resolve({ ok: false }); }, 30000);
      const onMessage = (e) => {
        const d = e.data;
        if (e.source !== frame.contentWindow || !d || d.source !== 'media-kit-relay' || d.type !== 'accepted') return;
        cleanup();
        resolve(d);
      };
      window.addEventListener('message', onMessage);
      const send = () => frame.contentWindow.postMessage({ source: 'media-kit', blob: blob, filename: params.filename, durationMs: durationMs }, '*');
      if (frame.contentDocument && frame.contentDocument.readyState === 'complete') send();
      else frame.addEventListener('load', send, { once: true });
    });
  }

  // Запасной путь, если посредник недоступен: загрузка средствами самой страницы.
  function saveFromPage(blob) {
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = params.filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    a.dispatchEvent(new MouseEvent('click', { bubbles: false, cancelable: true, view: window }));
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 60000);
  }

  async function run() {
    const video = document.querySelector('#movie_player video.html5-main-video') ||
      document.querySelector('#movie_player video') || document.querySelector('video');
    if (!video) return { error: 'Плеер не найден' };
    if (typeof MediaRecorder === 'undefined' || !video.captureStream) return { error: 'Браузер не поддерживает запись' };
    const player = video.closest('.html5-video-player') || video.parentElement;
    const isAd = () => /(^|\s)ad-showing(\s|$)/test(player.className);
    const skipAd = () => {
      const button = player.querySelector('.ytp-ad-skip-button, .ytp-ad-skip-button-modern');
      if (button) button.click();
    };

    if (video.readyState < 1 && !(await waitFor(video, 'loadedmetadata', 15000))) return { error: 'Видео не загрузилось' };

    // Реклама: пропускаем, где можно, и ждём окончания
    for (let i = 0; isAd() && i < 120; i++) {
      skipAd();
      await sleep(500);
    }
    if (isAd()) return { error: 'Дождитесь окончания рекламы' };

    const tap = await createTap(video);

    if (video.currentTime > 0.5) {
      video.currentTime = 0;
      await waitFor(video, 'seeked', 10000);
    }
    try {
      await video.play();
    } catch (e) {
      tap.restore();
      return { error: 'Браузер не запустил воспроизведение — нажмите ▶ в плеере и повторите' };
    }

    const captured = video.captureStream();
    let audioTrack = captured.getAudioTracks()[0] || null;
    let quiet = false;
    if (tap.ok) {
      audioTrack = tap.track;
      quiet = true;
    } else if (audioTrack) {
      video.muted = false; // беззвучный элемент ничего не записывает
    }
    const videoTracks = params.mode === 'audio' ? [] : captured.getVideoTracks();
    const tracks = videoTracks.concat(audioTrack ? [audioTrack] : []);
    if (!tracks.length) {
      tap.restore();
      return { error: 'В плеере нет записываемых дорожек' };
    }

    const mime = pickMime(videoTracks.length > 0);
    const width = video.videoWidth;
    const height = video.videoHeight;
    const rec = new MediaRecorder(new MediaStream(tracks), {
      mimeType: mime,
      videoBitsPerSecond: videoTracks.length ? clamp(width * height * 30 * 0.12, 1e6, 25e6) : undefined,
      audioBitsPerSecond: 128000
    });

    const chunks = [];
    const size = () => chunks.reduce((n, c) => n + c.size, 0);
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };

    // Паузу плеера (пользовательскую или на время рекламы) повторяем в записи
    let pausedByUs = false;
    const pause = () => {
      if (rec.state === 'recording') {
        rec.pause();
        pausedByUs = true;
      }
    };
    const resume = () => {
      if (pausedByUs && rec.state === 'paused') {
        rec.resume();
        pausedByUs = false;
      }
    };
    const onAd = () => {
      if (isAd()) {
        pause();
        skipAd();
      } else {
        resume();
      }
    };
    const onPause = () => { if (!isAd()) pause(); };
    const onPlay = () => { if (!isAd()) resume(); };
    video.addEventListener('pause', onPause);
    video.addEventListener('play', onPlay);
    const adTimer = setInterval(onAd, 500);

    const startMedia = video.currentTime;
    let endMedia = startMedia;
    let finished = false;
    let resolving = null;
    let progressTimer = 0;
    let signalFinished = () => {};
    const finishedSignal = new Promise((resolve) => { signalFinished = resolve; });

    // Единая процедура завершения: конец ролика, кнопка «Остановить» или уход со страницы
    const finish = () => {
      if (finished) return;
      finished = true;
      endMedia = video.currentTime;
      clearInterval(adTimer);
      clearInterval(progressTimer);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('play', onPlay);
      globalThis.__mkRecorder = null;
      tap.restore();
      resolving = new Promise((resolve) => {
        rec.onstop = () => resolve();
        if (rec.state !== 'inactive') rec.stop();
        else resolve();
      });
      signalFinished();
    };
    globalThis.__mkRecorder = { stop: () => { finish(); return resolving; } };

    const progress = () => report('recording', {
      pos: video.currentTime - startMedia,
      duration: Number.isFinite(video.duration) ? video.duration - startMedia : null,
      size: size(),
      quiet: quiet
    });
    progressTimer = setInterval(() => {
      progress();
      if (!video.isConnected) finish(); // плеер заменили (переход на другое видео) — сохраняем что есть
    }, 1000);

    rec.start(1000);
    await progress();
    await Promise.race([
      finishedSignal,
      waitFor(video, 'ended', 24 * 3600 * 1000).then((ok) => { if (ok) finish(); })
    ]);
    await resolving;

    let blob = new Blob(chunks, { type: mime.split(';')[0] });
    if (!blob.size) return { error: 'Запись получилась пустой' };
    const durationMs = Math.max(1, Math.round((endMedia - startMedia) * 1000));
    if (globalThis.MediaWebM) blob = await globalThis.MediaWebM.withDuration(blob, durationMs);

    await report('saving', { size: blob.size, durationMs: durationMs });
    const sent = await sendToRelay(blob, durationMs);
    if (!sent.ok) saveFromPage(blob);
    return {
      ok: true,
      size: blob.size,
      durationMs: durationMs,
      quiet: quiet,
      width: width,
      height: height,
      viaPage: !sent.ok
    };
  }

  try {
    return await run();
  } catch (e) {
    return { error: (e && e.message) || String(e) };
  }
})();
