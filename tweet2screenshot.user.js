// ==UserScript==
// @name         Tweet2Screenshot
// @namespace    https://github.com/L-at-nnes/tweet2screenshot
// @version      1.0.0
// @description  Adds "Download post" to the share menu on X: a clean screenshot of the post, the original files for image posts, and an MP4 of the post with its video playing inside.
// @author       L-at-nnes
// @homepageURL  https://github.com/L-at-nnes/tweet2screenshot
// @downloadURL  https://raw.githubusercontent.com/L-at-nnes/tweet2screenshot/main/tweet2screenshot.user.js
// @updateURL    https://raw.githubusercontent.com/L-at-nnes/tweet2screenshot/main/tweet2screenshot.user.js
// @match        https://x.com/*
// @match        https://twitter.com/*
// @require      https://cdnjs.cloudflare.com/ajax/libs/html-to-image/1.11.11/html-to-image.min.js
// @require      https://cdn.jsdelivr.net/npm/mp4box@0.5.2/dist/mp4box.all.min.js
// @require      https://cdn.jsdelivr.net/npm/mp4-muxer@5.1.3/build/mp4-muxer.js
// @grant        GM_xmlhttpRequest
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const MENU_ID = 't2s-menu-item';
  const ARTICLE = 'article[data-testid="tweet"]';
  const SHOT_WIDTH = 450;  // css px, roughly the mobile layout
  const PIXEL_RATIO = 2;
  const BOTTOM_PAD = 14;   // css px of space under the stats bar
  const MAX_VIDEO_WIDTH = 1280;

  /* ---------- post data ---------- */

  function extractPost(article) {
    // the post's own permalink is the link wrapping its <time>
    const link = article.querySelector('a[href*="/status/"] time')?.closest('a');
    const m = link && link.getAttribute('href').match(/^\/([^/]+)\/status\/(\d+)/);
    const handle = m ? m[1] : 'i';
    const id = m ? m[2] : '';

    const own = (el) => !el.closest('[data-testid="quoteTweet"]');

    // X can render one photo twice at different sizes, so key by media id
    const byId = new Map();
    article.querySelectorAll('[data-testid="tweetPhoto"] img').forEach((img) => {
      const mm = own(img) && img.src.match(/pbs\.twimg\.com\/media\/([\w-]+)/);
      if (mm && !byId.has(mm[1])) byId.set(mm[1], img.src);
    });

    return {
      handle,
      id,
      url: id ? `https://x.com/${handle}/status/${id}` : '',
      name: `tweet-${handle}-${id || Date.now()}`,
      photos: [...byId.values()],
      hasVideo: [...article.querySelectorAll('[data-testid="videoPlayer"]')].some(own),
      hasText: !!article.querySelector('[data-testid="tweetText"]')?.innerText.trim(),
      hasExtras: !!article.querySelector('[data-testid="quoteTweet"], [data-testid="card.wrapper"]'),
    };
  }

  function actionFor(post) {
    if (post.hasVideo && post.id) return 'video';
    if (post.photos.length && !post.hasText && !post.hasExtras) return 'image';
    return 'screenshot';
  }

  /* ---------- network and files ---------- */

  function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  function gmBlob(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        responseType: 'blob',
        onload: (r) => (r.status >= 200 && r.status < 300 ? resolve(r.response) : reject(new Error('HTTP ' + r.status))),
        onerror: () => reject(new Error('network error')),
      });
    });
  }

  // X's CSP and CORS block most hosts, so fall back to the userscript manager's request
  async function fetchBlob(url) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.blob();
    } catch (err) {
      if (typeof GM_xmlhttpRequest !== 'function') throw err;
      return gmBlob(url);
    }
  }

  async function getJson(url) {
    return JSON.parse(await (await fetchBlob(url)).text());
  }

  /* ---------- metadata (post link) ---------- */

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0) & 255);

  function concat(...parts) {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    parts.forEach((p) => { out.set(p, o); o += p.length; });
    return out;
  }

  // PNG: tEXt chunks after IHDR. JPEG: COM segment after SOI.
  async function tagImage(blob, url) {
    if (!url) return blob;
    const bytes = new Uint8Array(await blob.arrayBuffer());

    if (bytes[0] === 0x89 && bytes[1] === 0x50) {
      const textChunk = (key) => {
        const body = concat(ascii('tEXt'), ascii(key), Uint8Array.of(0), ascii(url));
        const length = new Uint8Array(4);
        new DataView(length.buffer).setUint32(0, body.length - 4);
        const crc = new Uint8Array(4);
        new DataView(crc.buffer).setUint32(0, crc32(body));
        return concat(length, body, crc);
      };
      const afterIhdr = 33;
      return new Blob([bytes.slice(0, afterIhdr), textChunk('Source'), textChunk('Comment'), bytes.slice(afterIhdr)], { type: blob.type });
    }

    if (bytes[0] === 0xFF && bytes[1] === 0xD8) {
      const text = ascii(url);
      const segment = Uint8Array.of(0xFF, 0xFE, (text.length + 2) >> 8, (text.length + 2) & 255);
      return new Blob([bytes.slice(0, 2), segment, text, bytes.slice(2)], { type: blob.type });
    }

    return blob;
  }

  // MP4: a QuickTime comment (udta > ©cmt) appended to the moov box, which must be the last box in the file
  function tagMp4(buffer, url) {
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);

    let offset = 0, moov = -1;
    while (offset + 8 <= bytes.length) {
      let size = view.getUint32(offset);
      const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
      if (size === 1) size = Number(view.getBigUint64(offset + 8));
      if (size === 0) size = bytes.length - offset;
      if (type === 'moov') moov = offset;
      offset += size;
    }
    if (!url || moov < 0 || moov + view.getUint32(moov) !== bytes.length) return bytes;

    const text = new TextEncoder().encode(url);
    const cmt = new Uint8Array(12 + text.length);
    const cmtView = new DataView(cmt.buffer);
    cmtView.setUint32(0, cmt.length);
    cmt.set([0xA9, 0x63, 0x6D, 0x74], 4);
    cmtView.setUint16(8, text.length);
    cmtView.setUint16(10, 0x15C7); // language: English
    cmt.set(text, 12);

    const udta = new Uint8Array(8 + cmt.length);
    new DataView(udta.buffer).setUint32(0, udta.length);
    udta.set(ascii('udta'), 4);
    udta.set(cmt, 8);

    const out = concat(bytes, udta);
    new DataView(out.buffer).setUint32(moov, view.getUint32(moov) + udta.length);
    return out;
  }

  /* ---------- screenshot ---------- */

  function isHidden(node) {
    return node.nodeType === 1 && node.matches('[data-testid="caret"], [aria-label="Grok actions"], [data-testid="grok-actions"]');
  }

  // Photo carousels scroll sideways and would be cut off, so swap them for a grid during the capture.
  // Returns a function that restores the page.
  function expandCarousels(article) {
    const undo = [];

    article.querySelectorAll('[data-testid="ScrollSnap-SwipeableList"]').forEach((box) => {
      const byId = new Map();
      box.querySelectorAll('[data-testid="tweetPhoto"] img').forEach((img) => {
        const m = img.src.match(/pbs\.twimg\.com\/media\/([\w-]+)/);
        if (m && !byId.has(m[1])) byId.set(m[1], img.src.replace(/([?&])name=\w+/, '$1name=medium'));
      });
      if (byId.size < 2) return;

      const srcs = [...byId.values()];
      const grid = document.createElement('div');
      grid.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:2px;border-radius:16px;overflow:hidden;margin-top:12px;';
      srcs.forEach((src, i) => {
        const wide = i === srcs.length - 1 && srcs.length % 2 === 1;
        const cell = document.createElement('div');
        cell.style.cssText = `overflow:hidden;aspect-ratio:${wide ? '16/9' : '1/1'};${wide ? 'grid-column:1/-1;' : ''}`;
        const img = document.createElement('img');
        img.src = src;
        img.style.cssText = 'width:100%;height:100%;object-fit:cover;display:block;';
        cell.appendChild(img);
        grid.appendChild(cell);
      });

      // the carousel lives in an aspect-ratio wrapper (large padding-bottom) that holds its height
      let anchor = box;
      for (let el = box.parentElement; el && el !== article; el = el.parentElement) {
        if (parseFloat(getComputedStyle(el).paddingBottom) > 50) { anchor = el; break; }
      }
      const display = anchor.style.display;
      anchor.before(grid);
      anchor.style.display = 'none';
      undo.push(() => { grid.remove(); anchor.style.display = display; });
    });

    return () => undo.forEach((fn) => fn());
  }

  // Renders the post to a canvas. Also returns the video player's box (canvas px), if there is one.
  async function renderPost(article) {
    const bg = getComputedStyle(document.body).backgroundColor || '#fff';
    const saved = { width: article.style.width, maxWidth: article.style.maxWidth };
    let restoreCarousels = () => {};

    try {
      article.style.width = article.style.maxWidth = SHOT_WIDTH + 'px';
      restoreCarousels = expandCarousels(article);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

      const k = PIXEL_RATIO;
      const player = [...article.querySelectorAll('[data-testid="videoPlayer"]')].find((p) => !p.closest('[data-testid="quoteTweet"]'));
      const articleBox = article.getBoundingClientRect();
      const playerBox = player && player.getBoundingClientRect();
      const rect = playerBox && {
        x: (playerBox.left - articleBox.left) * k,
        y: (playerBox.top - articleBox.top) * k,
        w: playerBox.width * k,
        h: playerBox.height * k,
      };

      const canvas = await htmlToImage.toCanvas(article, {
        pixelRatio: k,
        cacheBust: false, // the cache-busting query string makes pbs.twimg.com return 404
        backgroundColor: bg,
        filter: (node) => !isHidden(node),
      });

      // on a post page X adds rows under the stats bar ("Relevant", "View quotes"): cut right below it
      const bar = [...article.querySelectorAll('[role="group"]')].find((g) => g.querySelector('[data-testid="reply"]'));
      const cropH = Math.min(canvas.height, bar ? Math.round((bar.getBoundingClientRect().bottom - articleBox.top) * k) : canvas.height);

      const padded = document.createElement('canvas');
      padded.width = canvas.width;
      padded.height = cropH + BOTTOM_PAD * k;
      const ctx = padded.getContext('2d');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, padded.width, padded.height);
      ctx.drawImage(canvas, 0, 0, canvas.width, cropH, 0, 0, canvas.width, cropH);
      return { canvas: padded, rect };
    } finally {
      restoreCarousels();
      article.style.width = saved.width;
      article.style.maxWidth = saved.maxWidth;
    }
  }

  async function screenshotPost(article, post) {
    const { canvas } = await renderPost(article);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('could not encode PNG');
    saveBlob(await tagImage(blob, post.url), post.name + '.png');
  }

  /* ---------- video ---------- */

  // Finds an MP4 for the post through X's syndication endpoint, then two public mirrors
  async function findVideoUrl(post) {
    const sources = [
      async () => {
        const token = ((Number(post.id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
        const j = await getJson(`https://cdn.syndication.twimg.com/tweet-result?id=${post.id}&token=${token}&lang=en`);
        return (j.mediaDetails || []).flatMap((m) => ((m.video_info && m.video_info.variants) || [])
          .filter((v) => v.content_type === 'video/mp4')
          .map((v) => ({ url: v.url, rate: v.bitrate || 0 })));
      },
      async () => {
        const j = await getJson(`https://api.fxtwitter.com/${post.handle}/status/${post.id}`);
        const videos = (j.tweet && j.tweet.media && j.tweet.media.videos) || [];
        return videos.flatMap((v) => [
          ...(v.formats || []).filter((f) => f.container === 'mp4' || /\.mp4/.test(f.url || '')).map((f) => ({ url: f.url, rate: f.bitrate || 0 })),
          ...(v.url && /\.mp4/.test(v.url) ? [{ url: v.url, rate: 0 }] : []),
        ]);
      },
      async () => {
        const j = await getJson(`https://api.vxtwitter.com/${post.handle}/status/${post.id}`);
        return (j.media_extended || []).filter((x) => x.type === 'video' || x.type === 'gif').map((x) => ({ url: x.url, rate: 0 }));
      },
    ];

    // the player is about 900px wide in the capture, so a 4K source only slows things down
    const width = (v) => Number((v.url.match(/\/(\d+)x\d+\//) || [])[1]) || 0;

    for (const source of sources) {
      try {
        const list = (await source()).filter((v) => v.url);
        const fit = list.filter((v) => width(v) <= MAX_VIDEO_WIDTH);
        const pool = fit.length ? fit : list;
        pool.sort((a, b) => b.rate - a.rate || width(b) - width(a));
        if (pool[0]) return pool[0].url;
      } catch (err) {
        console.warn('[Tweet2Screenshot] video lookup failed, trying the next source', err);
      }
    }
    return null;
  }

  // draws the post, then a video frame (cover fit, rounded corners) over the player area
  function paintFrame(ctx, base, rect, frame, sw, sh) {
    const scale = Math.max(rect.w / sw, rect.h / sh);
    const dw = sw * scale, dh = sh * scale;
    ctx.drawImage(base, 0, 0);
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(rect.x, rect.y, rect.w, rect.h, 16 * PIXEL_RATIO);
    ctx.clip();
    ctx.drawImage(frame, rect.x + (rect.w - dw) / 2, rect.y + (rect.h - dh) / 2, dw, dh);
    ctx.restore();
  }

  // reads the tracks, samples and codec setup out of an MP4
  async function demuxMp4(buffer) {
    const file = MP4Box.createFile();
    buffer.fileStart = 0;
    const info = await new Promise((resolve, reject) => {
      file.onError = reject;
      file.onReady = resolve;
      file.appendBuffer(buffer);
      file.flush();
    });

    const vTrack = info.videoTracks[0];
    const aTrack = info.audioTracks[0];
    if (!vTrack) throw new Error('no video track');

    const vSamples = [], aSamples = [];
    const total = vTrack.nb_samples + (aTrack ? aTrack.nb_samples : 0);
    await new Promise((resolve) => {
      file.onSamples = (id, user, samples) => {
        (id === vTrack.id ? vSamples : aSamples).push(...samples);
        if (vSamples.length + aSamples.length >= total) resolve();
      };
      file.setExtractionOptions(vTrack.id, null, { nbSamples: 500 });
      if (aTrack) file.setExtractionOptions(aTrack.id, null, { nbSamples: 500 });
      file.start();
      file.flush();
      setTimeout(resolve, 15000);
    });

    const entry = (track) => file.getTrackById(track.id).mdia.minf.stbl.stsd.entries[0];
    const avcC = entry(vTrack).avcC;
    if (!avcC) throw new Error('video is not H.264');
    const DS = typeof DataStream !== 'undefined' ? DataStream : MP4Box.DataStream;
    const stream = new DS(undefined, 0, DS.BIG_ENDIAN);
    avcC.write(stream);

    let audioConfig = null;
    try { audioConfig = aTrack && new Uint8Array(entry(aTrack).esds.esd.descs[0].descs[0].data); } catch (e) { /* audio is optional */ }

    return { vTrack, aTrack, vSamples, aSamples, videoConfig: new Uint8Array(stream.buffer, 8), audioConfig };
  }

  // Fast path: decode the source video, paint each frame into the post, re-encode as H.264.
  // The AAC audio is copied as is.
  async function encodePostVideo(article, videoUrl, post) {
    if (!window.VideoDecoder || !window.VideoEncoder) throw new Error('WebCodecs is not available');
    const { canvas: base, rect } = await renderPost(article);
    if (!rect) throw new Error('video player not found');

    const { vTrack, aTrack, vSamples, aSamples, videoConfig, audioConfig } = await demuxMp4(await (await fetchBlob(videoUrl)).arrayBuffer());
    const usec = (value, sample) => (value * 1e6) / sample.timescale;

    const W = base.width - (base.width % 2);
    const H = base.height - (base.height % 2);
    const out = document.createElement('canvas');
    out.width = W;
    out.height = H;
    const ctx = out.getContext('2d');

    const muxer = new Mp4Muxer.Muxer({
      target: new Mp4Muxer.ArrayBufferTarget(),
      video: { codec: 'avc', width: W, height: H },
      audio: audioConfig ? { codec: 'aac', numberOfChannels: aTrack.audio.channel_count, sampleRate: aTrack.audio.sample_rate } : undefined,
      fastStart: false, // keeps moov last, which tagMp4 relies on
      firstTimestampBehavior: 'cross-track-offset',
    });

    const fps = Math.max(1, Math.round(vTrack.nb_samples / (vTrack.duration / vTrack.timescale)));
    const encoderConfig = { codec: 'avc1.640033', width: W, height: H, bitrate: 6e6, framerate: fps };
    if (!(await VideoEncoder.isConfigSupported(encoderConfig)).supported) throw new Error('H.264 encoding is not supported');

    let failure = null;
    const encoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (e) => { failure = e; },
    });
    encoder.configure(encoderConfig);

    let count = 0;
    const decoder = new VideoDecoder({
      output: (frame) => {
        paintFrame(ctx, base, rect, frame, frame.displayWidth, frame.displayHeight);
        const composed = new VideoFrame(out, { timestamp: frame.timestamp, duration: frame.duration || undefined });
        encoder.encode(composed, { keyFrame: count++ % (fps * 2) === 0 });
        composed.close();
        frame.close();
      },
      error: (e) => { failure = e; },
    });
    decoder.configure({ codec: vTrack.codec, codedWidth: vTrack.video.width, codedHeight: vTrack.video.height, description: videoConfig });

    for (const s of vSamples) {
      if (failure) throw failure;
      while (decoder.decodeQueueSize > 8 || encoder.encodeQueueSize > 8) await new Promise((r) => setTimeout(r, 0));
      decoder.decode(new EncodedVideoChunk({
        type: s.is_sync ? 'key' : 'delta',
        timestamp: usec(s.cts, s),
        duration: usec(s.duration, s),
        data: s.data,
      }));
    }
    await decoder.flush();
    await encoder.flush();
    if (failure) throw failure;

    if (audioConfig) {
      const decoderConfig = { codec: 'mp4a.40.2', numberOfChannels: aTrack.audio.channel_count, sampleRate: aTrack.audio.sample_rate, description: audioConfig };
      aSamples.forEach((s, i) => muxer.addAudioChunkRaw(
        s.data, s.is_sync ? 'key' : 'delta', usec(s.cts, s), usec(s.duration, s), i === 0 ? { decoderConfig } : undefined
      ));
    }
    muxer.finalize();
    saveBlob(new Blob([tagMp4(muxer.target.buffer, post.url)], { type: 'video/mp4' }), post.name + '.mp4');
  }

  // Slow fallback: play the video and record the canvas in real time
  async function recordPostVideo(article, videoUrl, post) {
    const { canvas: base, rect } = await renderPost(article);
    if (!rect) throw new Error('video player not found');

    const video = document.createElement('video');
    const objectUrl = URL.createObjectURL(await fetchBlob(videoUrl));
    try {
      video.src = objectUrl;
      video.muted = true;
      video.playsInline = true;
      await new Promise((resolve, reject) => {
        video.onloadedmetadata = resolve;
        video.onerror = () => reject(new Error('video could not be read'));
      });

      const out = document.createElement('canvas');
      out.width = base.width - (base.width % 2);
      out.height = base.height - (base.height % 2);
      const ctx = out.getContext('2d');
      const draw = () => paintFrame(ctx, base, rect, video, video.videoWidth, video.videoHeight);

      const stream = out.captureStream(30);
      (video.captureStream ? video.captureStream().getAudioTracks() : []).forEach((t) => stream.addTrack(t));
      const mime = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
      if (!mime) throw new Error('video recording is not supported');

      const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 6e6 });
      const chunks = [];
      recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      const stopped = new Promise((resolve) => { recorder.onstop = resolve; });

      draw();
      recorder.start();
      await video.play();
      await new Promise((resolve) => {
        video.onended = resolve;
        const tick = () => { draw(); if (!video.ended) requestAnimationFrame(tick); };
        tick();
      });
      draw();
      recorder.stop();
      await stopped;
      saveBlob(new Blob(chunks, { type: mime }), post.name + (mime.includes('mp4') ? '.mp4' : '.webm'));
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  /* ---------- download action ---------- */

  async function downloadImages(post) {
    for (let i = 0; i < post.photos.length; i++) {
      const url = post.photos[i].replace(/([?&])name=\w+/, '$1name=orig');
      const format = (url.match(/[?&]format=(\w+)/) || [])[1] || 'jpg';
      const suffix = post.photos.length > 1 ? '-' + (i + 1) : '';
      const blob = await fetchBlob(url);
      if (!blob.size) throw new Error('empty file');
      saveBlob(await tagImage(blob, post.url), `${post.name}${suffix}.${format.replace('jpeg', 'jpg')}`);
    }
  }

  async function downloadVideo(article, post) {
    const url = await findVideoUrl(post);
    if (!url) {
      console.warn('[Tweet2Screenshot] no video file found, taking a screenshot instead');
      return false;
    }
    try {
      await encodePostVideo(article, url, post);
      return true;
    } catch (err) {
      console.warn('[Tweet2Screenshot] fast encoding failed, recording in real time', err);
    }
    try {
      await recordPostVideo(article, url, post);
      return true;
    } catch (err) {
      console.warn('[Tweet2Screenshot] recording failed, taking a screenshot instead', err);
      return false;
    }
  }

  async function run(article) {
    const post = extractPost(article);
    const action = actionFor(post);

    // no popup while working: the tab title shows a marker instead
    const title = document.title;
    document.title = '⏺ ' + title;
    try {
      if (action === 'video' && await downloadVideo(article, post)) return;
      if (action === 'image') return await downloadImages(post);
      await screenshotPost(article, post);
    } catch (err) {
      console.error('[Tweet2Screenshot]', err);
      toast('Download failed: ' + ((err && err.message) || 'an image could not be loaded'));
    } finally {
      document.title = title;
    }
  }

  function toast(text) {
    let el = document.getElementById('t2s-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 't2s-toast';
      el.style.cssText = 'position:fixed;left:50%;bottom:32px;transform:translateX(-50%);z-index:2147483647;background:#1d9bf0;color:#fff;font:600 14px -apple-system,Segoe UI,Roboto,sans-serif;padding:10px 16px;border-radius:8px;box-shadow:0 2px 12px rgba(0,0,0,.3);';
      document.body.appendChild(el);
    }
    el.textContent = text;
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.remove(), 3000);
  }

  /* ---------- share menu ---------- */

  // any click inside a post remembers it, since the share menu opens right after
  let lastArticle = null;
  document.addEventListener('click', (e) => {
    const article = e.target.closest && e.target.closest(ARTICLE);
    if (article) lastArticle = article;
  }, true);

  // X ignores Escape here and closes menus on a click on its backdrop, so click it.
  // The events carry no `view`: in a userscript sandbox `window` is a wrapper and the constructors throw.
  function closeMenu(menu) {
    const layers = document.getElementById('layers');
    const points = [[2, 2], [window.innerWidth - 2, 2]];
    const attempt = () => {
      if (!menu.isConnected || !points.length) return;
      const [x, y] = points.shift();
      const backdrop = document.elementFromPoint(x, y);
      if (layers && backdrop && layers.contains(backdrop)) {
        ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach((type) => {
          const EventType = type.startsWith('pointer') ? PointerEvent : MouseEvent;
          backdrop.dispatchEvent(new EventType(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));
        });
      }
      setTimeout(attempt, 150);
    };
    attempt();
  }

  const DOWNLOAD_ICON = '<g><path d="M11 3h2v10.59l3.3-3.3 1.4 1.42L12 17.41l-5.7-5.7 1.4-1.42 3.3 3.3V3zM4 19h16v2H4v-2z"/></g>';

  function injectMenuItem() {
    if (document.getElementById(MENU_ID)) return;
    const menu = [...document.querySelectorAll('[role="menu"]')].find((m) => /copy link|copier le lien/i.test(m.innerText || ''));
    const article = lastArticle;
    if (!menu || !article || !document.contains(article)) return;

    // clone a native entry so it picks up X's styling
    const template = menu.querySelector('[role="menuitem"]');
    if (!template) return;
    const item = template.cloneNode(true);
    item.id = MENU_ID;

    const icons = item.querySelectorAll('svg');
    icons.forEach((svg, i) => { if (i) svg.remove(); });
    if (icons[0]) icons[0].innerHTML = DOWNLOAD_ICON;

    const labels = [...item.querySelectorAll('span')].filter((s) => !s.querySelector('span') && s.textContent.trim());
    if (!labels.length) return;
    labels[0].textContent = 'Download post';
    labels.slice(1).forEach((s) => s.remove());

    item.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      try { closeMenu(menu); } catch (err) { console.warn('[Tweet2Screenshot] could not close the menu', err); }
      run(article);
    });
    menu.appendChild(item);
  }

  new MutationObserver(injectMenuItem).observe(document.documentElement, { childList: true, subtree: true });
})();
