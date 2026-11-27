#!/usr/bin/env node
/**
 * Headless end-to-end check: real Chrome, real network, real MSE/WebCodecs.
 *
 *   node e2e/run.mjs [scenario ...]
 *
 * Serves /dist and /e2e, launches google-chrome headless, drives it through
 * the DevTools protocol and waits until playback actually advances.
 */
import { createServer } from 'node:http';
import { createCipheriv, createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = normalize(join(fileURLToPath(new URL('.', import.meta.url)), '..'));
const PORT = 8123;
const CDP_PORT = 9333;
const CHROME = process.env.CHROME_BIN || process.env.CHROME_PATH || 'google-chrome';

const FIXTURE_DIR = '/tmp/fluxkit-fmp4-fixture';
const AES_KEY = Buffer.from('fluxkit-aes-key!'); // 16 bytes
const AES_IV = Buffer.alloc(16);
const AES_EXPLICIT_IV = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const AES_GCM_KEY = Buffer.alloc(32, 0x5a);
const AES_GCM_IV0 = Buffer.alloc(16, 0x11);
const AES_GCM_IV1 = Buffer.alloc(16, 0x22);

function encryptAes(plain, iv) {
  const cipher = createCipheriv('aes-128-cbc', AES_KEY, iv);
  return Buffer.concat([cipher.update(plain), cipher.final()]);
}

function encryptAesGcm(plain, iv) {
  const cipher = createCipheriv('aes-256-gcm', AES_GCM_KEY, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]);
}

/** Build a small fMP4 HLS stream (video + separate audio rendition). */
async function prepareFmp4Fixture({ hevc1080 = false } = {}) {
  await mkdir(FIXTURE_DIR, { recursive: true });
  const appleBase = 'https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4';
  const fetchRange = async (url, offset, length) => {
    const res = await fetch(url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` } });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return new Uint8Array(await res.arrayBuffer());
  };

  const video = [
    ['vinit.m4s', 0, 719],
    ['v0.m4s', 719, 1508000],
    ['v1.m4s', 1508719, 1510244],
  ];
  for (const [name, offset, length] of video) {
    await writeFile(join(FIXTURE_DIR, name), await fetchRange(`${appleBase}/v5/main.mp4`, offset, length));
  }
  // 720p / 1080p HEVC test clips (downloaded once, served locally to avoid CORS).
  // The 1080p clip is only needed by the benchmark scenarios, so a network
  // failure there must not break the rest of the suite.
  const clips = [
    ['bbb-hevc.mp4', 'https://test-videos.co.uk/vids/bigbuckbunny/mp4/h265/720/Big_Buck_Bunny_720_10s_1MB.mp4'],
  ];
  if (hevc1080) {
    clips.push([
      'bbb-hevc-1080.mp4',
      'https://test-videos.co.uk/vids/bigbuckbunny/mp4/h265/1080/Big_Buck_Bunny_1080_10s_2MB.mp4',
    ]);
  }
  let has1080 = false;
  for (const [name, url] of clips) {
    const path = join(FIXTURE_DIR, name);
    try {
      await readFile(path);
    } catch {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
        await writeFile(path, new Uint8Array(await res.arrayBuffer()));
      } catch (err) {
        if (name === 'bbb-hevc-1080.mp4') {
          console.warn(`skipping 1080p benchmarks: ${err.message}`);
          continue;
        }
        throw err;
      }
    }
    if (name === 'bbb-hevc-1080.mp4') has1080 = true;
  }

  const audio = [
    ['ainit.m4s', 0, 616],
    ['a0.m4s', 616, 121090],
    ['a1.m4s', 121706, 121201],
  ];
  for (const [name, offset, length] of audio) {
    await writeFile(join(FIXTURE_DIR, name), await fetchRange(`${appleBase}/a1/main.mp4`, offset, length));
  }

  const media = (init, a, b) => `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-MAP:URI="${init}"
#EXTINF:6,
${a}
#EXTINF:6,
${b}
#EXT-X-ENDLIST
`;
  await writeFile(join(FIXTURE_DIR, 'video.m3u8'), media('vinit.m4s', 'v0.m4s', 'v1.m4s'));
  await writeFile(join(FIXTURE_DIR, 'audio.m3u8'), media('ainit.m4s', 'a0.m4s', 'a1.m4s'));
  // Single fMP4 file (init + 2 media fragments) for the HTTP-FMP4 scenario.
  const videoOnly = Buffer.concat([
    await readFile(join(FIXTURE_DIR, 'vinit.m4s')),
    await readFile(join(FIXTURE_DIR, 'v0.m4s')),
    await readFile(join(FIXTURE_DIR, 'v1.m4s')),
  ]);
  await writeFile(join(FIXTURE_DIR, 'video-only.mp4'), videoOnly);

  // LL-HLS fixture: split the first 6s media segment into four parts that are
  // concatenated by the demuxer. The playlist route below reveals them over
  // time and emulates blocking reload.
  const firstSegment = await readFile(join(FIXTURE_DIR, 'v0.m4s'));
  const partCount = 4;
  const partSize = Math.ceil(firstSegment.length / partCount);
  for (let i = 0; i < partCount; i++) {
    await writeFile(
      join(FIXTURE_DIR, `llpart${i}.m4s`),
      firstSegment.subarray(i * partSize, (i + 1) * partSize),
    );
  }
  // AES-128 fixtures: standalone VOD playlist (implicit + explicit IV) and
  // the LL-HLS parts encrypted independently with the segment-level IV.
  await writeFile(join(FIXTURE_DIR, 'aes-key.bin'), AES_KEY);
  await writeFile(join(FIXTURE_DIR, 'aes-key2.bin'), AES_KEY);
  const v0 = await readFile(join(FIXTURE_DIR, 'v0.m4s'));
  const v1 = await readFile(join(FIXTURE_DIR, 'v1.m4s'));
  await writeFile(join(FIXTURE_DIR, 'enc-v0.m4s'), encryptAes(v0, AES_IV));
  await writeFile(join(FIXTURE_DIR, 'enc-v1.m4s'), encryptAes(v1, AES_EXPLICIT_IV));
  await writeFile(join(FIXTURE_DIR, 'seg0-full.m4s'), encryptAes(firstSegment, AES_IV));
  for (let i = 0; i < partCount; i++) {
    const path = join(FIXTURE_DIR, `llpart${i}.m4s`);
    await writeFile(path, encryptAes(await readFile(path), AES_IV));
  }
  await writeFile(
    join(FIXTURE_DIR, 'aes.m3u8'),
    `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-MAP:URI="vinit.m4s"
#EXT-X-KEY:METHOD=AES-128,URI="aes-key2.bin"
#EXTINF:6,
enc-v0.m4s
#EXT-X-KEY:METHOD=AES-128,URI="aes-key2.bin",IV=0x00112233445566778899aabbccddeeff
#EXTINF:6,
enc-v1.m4s
#EXT-X-KEY:METHOD=AES-128,URI="aes-key2.bin",IV=0x00112233445566778899aabbccddeeff
#EXTINF:6,
enc-v1.m4s
#EXT-X-ENDLIST
`,
  );
  await writeFile(join(FIXTURE_DIR, 'aes-gcm-key.bin'), AES_GCM_KEY);
  await writeFile(join(FIXTURE_DIR, 'enc-gcm-v0.m4s'), encryptAesGcm(v0, AES_GCM_IV0));
  await writeFile(join(FIXTURE_DIR, 'enc-gcm-v1.m4s'), encryptAesGcm(v1, AES_GCM_IV1));
  await writeFile(
    join(FIXTURE_DIR, 'aes-gcm.m3u8'),
    `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-MAP:URI="vinit.m4s"
#EXT-X-KEY:METHOD=AES-256-GCM,URI="aes-gcm-key.bin"
#EXTINF:6,
enc-gcm-v0.m4s
#EXTINF:6,
enc-gcm-v1.m4s
#EXT-X-ENDLIST
`,
  );

  // Alternate audio #2 and WebVTT subtitles for the track-selection scenario.
  await writeFile(join(FIXTURE_DIR, 'audio2.m3u8'), media('ainit.m4s', 'a0.m4s', 'a1.m4s'));
  await writeFile(
    join(FIXTURE_DIR, 'subs.m3u8'),
    `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXT-X-PLAYLIST-TYPE:VOD
#EXTINF:6,
subs0.vtt
#EXTINF:6,
subs1.vtt
#EXT-X-ENDLIST
`,
  );
  await writeFile(
    join(FIXTURE_DIR, 'subs0.vtt'),
    `WEBVTT
X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0

00:00:01.000 --> 00:00:04.000
Hello from FluxKit
`,
  );
  await writeFile(
    join(FIXTURE_DIR, 'subs1.vtt'),
    `WEBVTT
X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:540000

00:00:01.000 --> 00:00:04.000
Second subtitle
`,
  );
  await writeFile(
    join(FIXTURE_DIR, 'master.m3u8'),
    `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="English",AUTOSELECT=YES,DEFAULT=YES,URI="audio.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud2",LANGUAGE="es",NAME="Spanish",URI="audio2.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="en",NAME="English",AUTOSELECT=YES,DEFAULT=YES,URI="subs.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=960x540,CODECS="avc1.640020,mp4a.40.2",AUDIO="aud",SUBTITLES="subs"
video.m3u8
`,
  );
  // A second copy of the init segment exercises the EXT-X-MAP change path.
  await writeFile(join(FIXTURE_DIR, 'vinit2.m4s'), await readFile(join(FIXTURE_DIR, 'vinit.m4s')));

  // Two copies of the same 12s video with a discontinuity and a timestamp
  // reset in between: the timeline must rebase instead of collapsing.
  // ABR fixture: two variants with the same segments but different bandwidth
  // labels. Four 12s copies give the source enough segments to switch while
  // the VOD reader is still ahead of the playhead.
  const abrLines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:6', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-MAP:URI="vinit.m4s"'];
  for (let i = 0; i < 16; i++) {
    if (i > 0) abrLines.push('#EXT-X-DISCONTINUITY');
    abrLines.push('#EXTINF:6,', 'v0.m4s', '#EXTINF:6,', 'v1.m4s');
  }
  abrLines.push('#EXT-X-ENDLIST');
  const abrMedia = abrLines.join('\n') + '\n';
  await writeFile(join(FIXTURE_DIR, 'abr-low.m3u8'), abrMedia);
  await writeFile(join(FIXTURE_DIR, 'abr-high.m3u8'), abrMedia);
  await writeFile(
    join(FIXTURE_DIR, 'abr-master.m3u8'),
    `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=960x540,CODECS="avc1.640020"
abr-low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=960x540,CODECS="avc1.640020"
abr-high.m3u8
`,
  );

  await writeFile(
    join(FIXTURE_DIR, 'discontinuity.m3u8'),
    `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-MAP:URI="vinit.m4s"
#EXTINF:6,
v0.m4s
#EXTINF:6,
v1.m4s
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="vinit2.m4s"
#EXTINF:6,
v0.m4s
#EXTINF:6,
v1.m4s
#EXT-X-ENDLIST
`,
  );
  return { has1080 };
}

const scenarios = [
  {
    name: 'hls-mse',
    url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
    decoder: 'mse',
    expect: { minTime: 1.0, minFrames: 3 },
  },
  {
    name: 'flv-mse',
    url: 'https://sf1-cdn-tos.huoshanstatic.com/obj/media-fe/xgplayer_doc_video/flv/xgplayer-demo-360p.flv',
    decoder: 'mse',
    expect: { minTime: 1.0, minFrames: 3 },
  },
  {
    name: 'mp4-mse',
    url: 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4',
    decoder: 'mse',
    expect: { minTime: 1.0, minFrames: 3 },
  },
  {
    name: 'hevc-software',
    url: `http://127.0.0.1:${PORT}/fixtures/bbb-hevc.mp4`,
    decoder: 'software',
    soft: true,
    expect: { minTime: 0.4, minFrames: 3 },
    probe: `(async () => { const b = await window.__player.snapshot(); return { ok: b.size > 0, shot: b.size }; })()`,
  },
  {
    name: 'h264-high-software',
    url: `http://127.0.0.1:${PORT}/fixtures/video-only.mp4`,
    decoder: 'software',
    soft: true,
    expect: { minTime: 0.4, minFrames: 3 },
    probe: `(async () => {
      const b = await window.__player.snapshot();
      const canvas = document.querySelector('#stage canvas');
      const gl = canvas && canvas.getContext('webgl');
      let avg = 0;
      if (gl) {
        const pixels = new Uint8Array(4 * 400);
        gl.readPixels(
          Math.max(0, (canvas.width >> 1) - 10),
          Math.max(0, (canvas.height >> 1) - 10),
          20,
          20,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          pixels,
        );
        let sum = 0;
        for (let i = 0; i < pixels.length; i += 4) sum += pixels[i] + pixels[i + 1] + pixels[i + 2];
        avg = Math.round(sum / (pixels.length / 4) / 3);
      }
      return { ok: b.size > 0 && avg > 8, shot: b.size, avg };
    })()`,
  },
  {
    name: 'h264-high-worker',
    url: `http://127.0.0.1:${PORT}/fixtures/video-only.mp4`,
    decoder: 'software',
    soft: true,
    worker: true,
    expect: { minTime: 0.4, minFrames: 3 },
    expectWorker: true,
  },
  {
    name: 'hevc-software-worker',
    url: `http://127.0.0.1:${PORT}/fixtures/bbb-hevc.mp4`,
    decoder: 'software',
    soft: true,
    worker: true,
    expect: { minTime: 0.4, minFrames: 3 },
    expectWorker: true,
    probe: `(async () => {
      const canvas = document.querySelector('#stage canvas');
      const ctx = canvas && canvas.getContext('2d');
      if (!ctx) return { ok: false, reason: 'no 2d canvas' };
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let sum = 0;
      let n = 0;
      for (let i = 0; i < data.length; i += 4 * 499) {
        sum += data[i] + data[i + 1] + data[i + 2];
        n += 3;
      }
      const avg = n ? sum / n : 0;
      const shot = await window.__player.snapshot();
      return { ok: avg > 8 && shot.size > 0, avg: Math.round(avg), shot: shot.size };
    })()`,
  },
  {
    name: 'hevc-umd-worker',
    url: `http://127.0.0.1:${PORT}/fixtures/bbb-hevc.mp4`,
    decoder: 'software',
    soft: true,
    worker: true,
    umd: true,
    expect: { minTime: 0.4, minFrames: 3 },
    expectWorker: true,
  },
  {
    name: 'hevc-1080p-main',
    url: `http://127.0.0.1:${PORT}/fixtures/bbb-hevc-1080.mp4`,
    decoder: 'software',
    soft: true,
    expect: { minTime: 0.4, minFrames: 3 },
    probe: `(async () => {
      const p = window.__player;
      const t0 = performance.now();
      const f0 = p.stats.decodedVideoFrames;
      const d0 = p.stats.droppedVideoFrames;
      let maxGap = 0;
      let last = performance.now();
      let maxBacklog = 0;
      const timer = setInterval(() => {
        const now = performance.now();
        maxGap = Math.max(maxGap, now - last);
        last = now;
        maxBacklog = Math.max(maxBacklog, p.stats.bufferAhead);
      }, 50);
      await new Promise((r) => setTimeout(r, 4000));
      clearInterval(timer);
      const s = p.stats;
      const span = (performance.now() - t0) / 1000;
      const fps = (s.decodedVideoFrames - f0) / span;
      return {
        ok: s.width === 1920 && fps >= 2,
        fps: Math.round(fps * 10) / 10,
        frames: s.decodedVideoFrames,
        dropped: s.droppedVideoFrames - d0,
        maxGap: Math.round(maxGap),
        maxBacklog: Math.round(maxBacklog * 10) / 10,
      };
    })()`,
  },
  {
    name: 'hevc-1080p-worker',
    url: `http://127.0.0.1:${PORT}/fixtures/bbb-hevc-1080.mp4`,
    decoder: 'software',
    soft: true,
    worker: true,
    expect: { minTime: 0.4, minFrames: 3 },
    expectWorker: true,
    probe: `(async () => {
      const p = window.__player;
      const t0 = performance.now();
      const f0 = p.stats.decodedVideoFrames;
      const d0 = p.stats.droppedVideoFrames;
      let maxGap = 0;
      let last = performance.now();
      let maxBacklog = 0;
      const timer = setInterval(() => {
        const now = performance.now();
        maxGap = Math.max(maxGap, now - last);
        last = now;
        maxBacklog = Math.max(maxBacklog, p.stats.bufferAhead);
      }, 50);
      await new Promise((r) => setTimeout(r, 4000));
      clearInterval(timer);
      const s = p.stats;
      const span = (performance.now() - t0) / 1000;
      const fps = (s.decodedVideoFrames - f0) / span;
      return {
        ok: s.width === 1920 && s.decodeWorker === true && fps >= 5,
        fps: Math.round(fps * 10) / 10,
        frames: s.decodedVideoFrames,
        dropped: s.droppedVideoFrames - d0,
        maxGap: Math.round(maxGap),
        maxBacklog: Math.round(maxBacklog * 10) / 10,
      };
    })()`,
  },
  {
    name: 'software-rate',
    url: `http://127.0.0.1:${PORT}/fixtures/bbb-hevc.mp4`,
    decoder: 'software',
    soft: true,
    expect: { minTime: 0.4, minFrames: 3 },
    probe: `(async () => {
      const p = window.__player;
      const started = performance.now();
      const before = p.currentTime;
      p.setPlaybackRate(2);
      await new Promise((r) => setTimeout(r, 2000));
      const elapsed = (performance.now() - started) / 1000;
      const media = (p.currentTime - before) / 1000;
      p.setPlaybackRate(1);
      return {
        ok: elapsed > 0 && media / elapsed > 1.4,
        ratio: Math.round((media / elapsed) * 100) / 100,
        media: Math.round(media * 100) / 100,
        elapsed: Math.round(elapsed * 100) / 100,
      };
    })()`,
  },
  {
    name: 'canvas-seek',
    url: `http://127.0.0.1:${PORT}/fixtures/master.m3u8`,
    decoder: 'webcodecs',
    expect: { minTime: 0.5, minFrames: 3 },
    probe: `(async () => {
      const p = window.__player;
      await p.seek(6000);
      const started = performance.now();
      while (p.currentTime < 5_900 && performance.now() - started < 8_000) {
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 300));
      return {
        ok: p.currentTime >= 5_900 && p.currentTime < 9_000 && p.decoderMode === 'webcodecs',
        time: Math.round(p.currentTime),
        decoder: p.decoderMode,
        frames: p.stats.decodedVideoFrames,
      };
    })()`,
  },
  {
    name: 'hevc-auto',
    url: `http://127.0.0.1:${PORT}/fixtures/bbb-hevc.mp4`,
    decoder: 'auto',
    soft: true,
    expect: { minTime: 0.4, minFrames: 3 },
  },
  {
    name: 'mp4-webcodecs',
    url: 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4',
    decoder: 'webcodecs',
    expect: { minTime: 0.8, minFrames: 3 },
  },
  {
    name: 'hls-fmp4',
    url: `http://127.0.0.1:${PORT}/fixtures/master.m3u8`,
    decoder: 'mse',
    expect: { minTime: 1.0, minFrames: 3 },
  },
  {
    name: 'hls-tracks',
    url: `http://127.0.0.1:${PORT}/fixtures/master.m3u8`,
    decoder: 'mse',
    expect: { minTime: 0.5, minFrames: 3 },
    probe: `(async () => {
      const p = window.__player;
      const audio = p.audioTracks;
      const subtitles = p.subtitleTracks;
      if (audio.length < 2 || subtitles.length < 1) {
        return { ok: false, audio, subtitles };
      }
      const target = audio.find((track) => !track.active);
      await p.selectAudioTrack(target.id);
      const audioOk = p.audioTracks.some((track) => track.active && track.id === target.id);
      p.selectSubtitleTrack(subtitles[0].id);
      const started = performance.now();
      while (p.currentTime < 1_400 && performance.now() - started < 8_000) {
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 400));
      const overlay = document.querySelector('.fk-subtitles');
      const text = overlay ? overlay.textContent || '' : '';
      return {
        ok: audioOk && p.subtitleTracks.some((track) => track.active) && text.includes('Hello'),
        audio: p.audioTracks,
        subtitle: p.subtitleTracks,
        text,
        time: Math.round(p.currentTime),
        audioOk,
      };
    })()`,
  },
  {
    name: 'hls-abr',
    url: `http://127.0.0.1:${PORT}/fixtures/abr-master.m3u8`,
    decoder: 'mse',
    expect: { minTime: 0.5, minFrames: 3 },
    probe: `(async () => {
      const p = window.__player;
      const changes = [];
      p.on('qualitychange', (event) => changes.push(event.bandwidth));
      p.setQuality(400000);
      const waitLow = performance.now() + 6000;
      while (p.stats.variantBandwidth !== 400000 && performance.now() < waitLow) {
        await new Promise((r) => setTimeout(r, 100));
      }
      const lowOk = p.stats.variantBandwidth === 400000;
      p.setQuality(2000000);
      const waitHigh = performance.now() + 6000;
      while (p.stats.variantBandwidth !== 2000000 && performance.now() < waitHigh) {
        await new Promise((r) => setTimeout(r, 100));
      }
      return {
        ok: lowOk && p.stats.variantBandwidth === 2000000 && changes.includes(400000) && changes.includes(2000000),
        changes,
        bandwidth: p.stats.variantBandwidth,
        time: Math.round(p.currentTime),
      };
    })()`,
  },
  {
    name: 'hls-discontinuity',
    url: `http://127.0.0.1:${PORT}/fixtures/discontinuity.m3u8`,
    decoder: 'mse',
    expect: { minTime: 0.5, minFrames: 3 },
    probe: `(async () => {
      const p = window.__player;
      p.setPlaybackRate(4);
      const started = performance.now();
      while (p.currentTime < 13_000 && performance.now() - started < 12_000) {
        await new Promise((r) => setTimeout(r, 200));
      }
      p.setPlaybackRate(1);
      return {
        ok: !window.__error && p.currentTime >= 13_000 && p.duration >= 23_000,
        time: Math.round(p.currentTime * 100) / 100,
        duration: Math.round(p.duration * 100) / 100,
        error: window.__error,
      };
    })()`,
  },
  {
    name: 'llhls-parts',
    url: `http://127.0.0.1:${PORT}/fixtures/llhls.m3u8`,
    decoder: 'mse',
    expect: { minTime: 0.5, minFrames: 3 },
    probe: `(async () => {
      const p = window.__player;
      let stats = null;
      const started = performance.now();
      while (performance.now() - started < 12_000) {
        stats = await (await fetch('/fixtures/llhls-stats')).json();
        if (stats.parts >= 4 && p.currentTime >= 1_000) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      return {
        ok:
          !!stats &&
          stats.parts >= 4 &&
          stats.full === 0 &&
          stats.blocked >= 1 &&
          p.currentTime >= 1_000,
        time: Math.round(p.currentTime),
        ...stats,
      };
    })()`,
  },
  {
    name: 'hls-aes128',
    url: `http://127.0.0.1:${PORT}/fixtures/aes.m3u8`,
    decoder: 'mse',
    expect: { minTime: 0.5, minFrames: 3 },
    probe: `(async () => {
      const p = window.__player;
      p.setPlaybackRate(4);
      const started = performance.now();
      while (p.currentTime < 6_500 && performance.now() - started < 12_000) {
        await new Promise((r) => setTimeout(r, 200));
      }
      p.setPlaybackRate(1);
      const stats = await (await fetch('/fixtures/aes-stats')).json();
      return {
        ok: !window.__error && p.currentTime >= 6_500 && stats.keys === 1,
        time: Math.round(p.currentTime),
        duration: Math.round(p.duration),
        keys: stats.keys,
        error: window.__error,
      };
    })()`,
  },
  {
    name: 'hls-aes256',
    url: `http://127.0.0.1:${PORT}/fixtures/aes-gcm.m3u8`,
    decoder: 'mse',
    expect: { minTime: 0.5, minFrames: 3 },
    probe: `(async () => {
      const p = window.__player;
      p.setPlaybackRate(4);
      const started = performance.now();
      while (p.currentTime < 6_500 && performance.now() - started < 12_000) {
        await new Promise((r) => setTimeout(r, 200));
      }
      p.setPlaybackRate(1);
      const stats = await (await fetch('/fixtures/aes-stats')).json();
      return {
        ok: !window.__error && p.currentTime >= 6_500 && stats.gcm === 1,
        time: Math.round(p.currentTime),
        duration: Math.round(p.duration),
        gcm: stats.gcm,
        error: window.__error,
      };
    })()`,
  },
  {
    name: 'ws-flv',
    url: `ws://127.0.0.1:${PORT}/live.flv`,
    decoder: 'mse',
    expect: { minTime: 1.0, minFrames: 3 },
  },
  {
    name: 'http-fmp4',
    url: `http://127.0.0.1:${PORT}/fixtures/video-only.mp4`,
    decoder: 'mse',
    expect: { minTime: 1.0, minFrames: 3 },
  },
  {
    name: 'g711-tone',
    url: `http://127.0.0.1:${PORT}/fixtures/g711-tone.flv`,
    decoder: 'mse',
    expect: { minTime: 1.0, minFrames: 3 },
    expectAudioPeak: 0.1,
  },
  {
    name: 'controls',
    url: 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4',
    decoder: 'mse',
    controls: true,
    expect: { minTime: 0.5, minFrames: 3 },
    probe: `(async () => {
      const p = window.__player;
      const hasBar = !!document.querySelector('.fk-controls');
      const shot = await p.snapshot();
      p.startRecording();
      await new Promise((r) => setTimeout(r, 1200));
      const rec = await p.stopRecording();
      p.setPlaybackRate(1.5);
      const rate = p.playbackRate;
      return {
        ok: hasBar && shot.size > 0 && !!rec && rec.size > 0 && rate === 1.5,
        hasBar,
        shot: shot.size,
        rec: rec ? rec.size : 0,
        rate,
      };
    })()`,
  },
  {
    name: 'reconnect',
    url: `http://127.0.0.1:${PORT}/fixtures/flaky.flv`,
    decoder: 'mse',
    expect: { minTime: 0.5, minFrames: 3 },
    minReconnects: 1,
  },
  {
    name: 'error-json',
    url: `http://127.0.0.1:${PORT}/fixtures/error.json`,
    decoder: 'auto',
    expectError: 'HTTP 404: 无效的流地址',
  },
  {
    name: 'hls-auto',
    url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
    decoder: 'auto',
    expect: { minTime: 1.0, minFrames: 3 },
  },
];

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.map': 'application/json',
  '.wasm': 'application/wasm',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.m4s': 'video/iso.segment',
};

function startServer() {
  return new Promise((resolve) => {
    let flvCache = null;
    const llhls = {
      startedAt: 0,
      parts: 0,
      full: 0,
      blocked: 0,
      total: 4,
      revealMs: 500,
    };
    const aesKeyRequests = { llhls: 0, aes: 0, gcm: 0 };
    const llhlsRevealed = () => {
      // Do not start the clock until the first part is actually requested, so
      // blocking reload is exercised even on slow machines.
      if (llhls.startedAt === 0) return 1;
      return Math.min(
        llhls.total,
        1 + Math.floor((Date.now() - llhls.startedAt) / llhls.revealMs),
      );
    };

    const server = createServer(async (req, res) => {
      try {
        const requestUrl = new URL(req.url, 'http://x');
        const path = decodeURIComponent(requestUrl.pathname);
        if (path === '/fixtures/flaky.flv') {
          // Stream a slice of the FLV with no Content-Length, then abruptly
          // close the socket: the player should reconnect.
          const data = await readFile(FLV_FIXTURE);
          res.writeHead(200, { 'content-type': 'video/x-flv', 'cache-control': 'no-store' });
          let offset = 0;
          const timer = setInterval(() => {
            if (offset >= 700_000) {
              clearInterval(timer);
              res.destroy();
              return;
            }
            const chunk = data.subarray(offset, offset + 12 * 1024);
            offset += chunk.length;
            if (!res.write(chunk)) {
              // Backpressure is fine; keep the timer simple.
            }
          }, 30);
          res.on('close', () => clearInterval(timer));
          return;
        }
        if (path === '/fixtures/aes-stats') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ keys: aesKeyRequests.aes, gcm: aesKeyRequests.gcm }));
          return;
        }
        if (path === '/fixtures/aes-key.bin' || path === '/fixtures/aes-key2.bin') {
          if (path === '/fixtures/aes-key.bin') aesKeyRequests.llhls += 1;
          else aesKeyRequests.aes += 1;
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.end(AES_KEY);
          return;
        }
        if (path === '/fixtures/aes-gcm-key.bin') {
          aesKeyRequests.gcm += 1;
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.end(AES_GCM_KEY);
          return;
        }
        if (path === '/fixtures/llhls-stats') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              parts: llhls.parts,
              full: llhls.full,
              blocked: llhls.blocked,
              keys: aesKeyRequests.llhls,
            }),
          );
          return;
        }
        if (path === '/fixtures/llhls.m3u8') {
          const requestedPart = requestUrl.searchParams.get('_HLS_part');
          if (requestedPart !== null) {
            const wanted = Number(requestedPart);
            if (wanted > 0 && wanted >= llhlsRevealed() && llhlsRevealed() < llhls.total) {
              llhls.blocked += 1;
              while (wanted >= llhlsRevealed() && llhlsRevealed() < llhls.total) {
                await new Promise((r) => setTimeout(r, 40));
              }
            }
          }
          const revealed = llhlsRevealed();
          const complete = revealed >= llhls.total;
          let playlist = `#EXTM3U
#EXT-X-VERSION:9
#EXT-X-TARGETDURATION:6
#EXT-X-PART-INF:PART-TARGET=1.5
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=3
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-MAP:URI="vinit.m4s"
#EXT-X-KEY:METHOD=AES-128,URI="aes-key.bin"
`;
          for (let i = 0; i < revealed; i++) {
            playlist += `#EXT-X-PART:DURATION=1.5,URI="llpart${i}.m4s"\n`;
          }
          if (complete) {
            playlist += '#EXTINF:6,\nseg0-full.m4s\n#EXT-X-ENDLIST\n';
          }
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
          res.end(playlist);
          return;
        }
        if (path === '/fixtures/seg0-full.m4s') {
          llhls.full += 1;
        } else if (/^\/fixtures\/llpart\d+\.m4s$/.test(path)) {
          if (path === '/fixtures/llpart0.m4s' && llhls.startedAt === 0) {
            llhls.startedAt = Date.now();
          }
          llhls.parts += 1;
        }
        if (path === '/fixtures/error.json') {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, message: '无效的流地址' }));
          return;
        }
        if (path === '/') {
          res.writeHead(302, { location: '/e2e/page.html' });
          res.end();
          return;
        }
        const isFixture = path.startsWith('/fixtures/');
        const isVendor = path.startsWith('/vendor/');
        const isOpenH264 = path.startsWith('/openh264/');
        let file;
        if (isFixture) file = normalize(join(FIXTURE_DIR, path.slice('/fixtures/'.length)));
        else if (isVendor) file = normalize(join(root, 'node_modules/@yume-chan', path.slice('/vendor/'.length)));
        else if (isOpenH264)
          file = normalize(
            join(root, 'node_modules/@enaium/openh264-kmp', path.slice('/openh264/'.length)),
          );
        else file = normalize(join(root, path));
        const allowed = isFixture
          ? file.startsWith(FIXTURE_DIR)
          : isVendor
            ? file.startsWith(normalize(join(root, 'node_modules/@yume-chan')))
            : isOpenH264
              ? file.startsWith(normalize(join(root, 'node_modules/@enaium/openh264-kmp')))
              : file.startsWith(root);
        if (!allowed) {
          res.writeHead(403).end();
          return;
        }
        const body = await readFile(file);
        res.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream' });
        res.end(body);
      } catch {
        res.writeHead(404).end('not found');
      }
    });
    // Minimal WebSocket-FLV server (binary frames + close) for the ws-flv test.
    server.on('upgrade', async (req, socket) => {
      socket.on('error', () => {});
      const key = req.headers['sec-websocket-key'];
      if (!key) {
        socket.destroy();
        return;
      }
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );

      try {
        if (!flvCache) flvCache = await readFile(FLV_FIXTURE);
        const data = flvCache;
        let offset = 0;
        const pump = () => {
          if (socket.destroyed || !socket.writable) return;
          if (offset >= data.length) {
            socket.write(Buffer.from([0x88, 0x00]));
            socket.end();
            return;
          }
          const chunk = data.subarray(offset, offset + 32 * 1024);
          offset += chunk.length;
          const header =
            chunk.length < 126
              ? Buffer.from([0x82, chunk.length])
              : Buffer.from([0x82, 126, chunk.length >> 8, chunk.length & 0xff]);
          socket.write(Buffer.concat([header, chunk]));
          setTimeout(pump, 16);
        };
        pump();
      } catch (err) {
        socket.destroy();
      }
    });

    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForDebugger() {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const page = list.find((p) => p.type === 'page');
      if (page) return page;
    } catch {
      // not up yet
    }
    await sleep(100);
  }
  throw new Error('Chrome DevTools endpoint did not come up');
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.ws.send(JSON.stringify({ id, method, params }));
    return promise;
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    return result.result?.value;
  }
}

const GECKO_PORT = Number(process.env.GECKO_PORT || 4445 + (process.pid % 1000));
const SNAP_GECKODRIVER = '/snap/firefox/current/usr/lib/firefox/geckodriver';
const SNAP_FIREFOX = '/snap/firefox/current/usr/lib/firefox/firefox';
const GECKODRIVER = process.env.GECKODRIVER || (existsSync(SNAP_GECKODRIVER) ? SNAP_GECKODRIVER : 'geckodriver');
const FIREFOX_BIN =
  process.env.FIREFOX_BIN || (existsSync(SNAP_FIREFOX) ? SNAP_FIREFOX : undefined);

async function startGeckodriver() {
  const child = spawn(GECKODRIVER, [`--port=${GECKO_PORT}`], {
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: true,
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${GECKO_PORT}/status`);
      if (res.ok) return child;
    } catch {
      // not up yet
    }
    await sleep(100);
  }
  if (stderr && process.env.DEBUG_FIREFOX) console.error(stderr.slice(-2000));
  throw new Error('geckodriver did not start (set GECKODRIVER to its path)');
}

function stopGeckodriver(child) {
  if (!child) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // Snapped geckodriver builds can deny signals from the host; use a
    // standalone release binary (GECKODRIVER=...) if that matters.
  }
}

class FirefoxDriver {
  constructor(sessionId) {
    this.sessionId = sessionId;
  }

  async command(method, path, body) {
    const res = await fetch(`http://127.0.0.1:${GECKO_PORT}/session/${this.sessionId}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.value?.message || `WebDriver ${method} ${path} failed (${res.status})`);
    }
    return data.value;
  }

  async navigate(url) {
    await this.command('POST', '/url', { url });
  }

  async evaluate(expression) {
    const wrapped = `const done = arguments[arguments.length - 1];
Promise.resolve((0, eval)(arguments[0])).then(
  (value) => done(value),
  (err) => done({ __evalError: String(err && err.stack ? err.stack : err) }),
);`;
    const value = await this.command('POST', '/execute/async', {
      script: wrapped,
      args: [expression],
    });
    if (value && value.__evalError) throw new Error(value.__evalError);
    return value;
  }

  async close() {
    try {
      await this.command('DELETE', '');
    } catch {
      // session already gone
    }
  }
}

async function startFirefoxDriver() {
  const prefs = {
    'media.autoplay.default': 0,
    'media.autoplay.blocking_policy': 0,
    'media.autoplay.block-webaudio': false,
    'media.autoplay.allow-extension-background-pages': true,
    'network.http.http2.enabled': true,
  };
  const res = await fetch(`http://127.0.0.1:${GECKO_PORT}/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      capabilities: {
        alwaysMatch: {
          browserName: 'firefox',
          acceptInsecureCerts: true,
          'moz:firefoxOptions': {
            ...(FIREFOX_BIN ? { binary: FIREFOX_BIN } : {}),
            args: ['-headless', '--width=800', '--height=600'],
            prefs,
          },
        },
      },
    }),
  });
  const data = await res.json();
  const sessionId = data.value?.sessionId;
  if (!res.ok || !sessionId) {
    throw new Error(data.value?.message || 'could not create a Firefox WebDriver session');
  }
  const driver = new FirefoxDriver(sessionId);
  await driver
    .command('POST', '/timeouts', { script: 60_000, pageLoad: 60_000, implicit: 0 })
    .catch(() => undefined);
  return driver;
}

function scenarioUrl(scenario) {
  return `http://127.0.0.1:${PORT}/e2e/page.html?url=${encodeURIComponent(scenario.url)}&decoder=${scenario.decoder}${scenario.soft ? '&soft=1' : ''}${scenario.controls ? '&controls=1' : ''}${scenario.worker ? '&worker=1' : ''}${scenario.umd ? '&umd=1' : ''}`;
}

async function runWithEvaluator(scenario, evaluate) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < 30_000) {
    const snapshot = await evaluate('window.__snapshot ? window.__snapshot() : null');
    if (snapshot) {
      last = snapshot;
      if (scenario.expectError) {
        if (snapshot.error) break;
      } else {
        if (snapshot.error) break;
        const audioOk =
          scenario.expectAudioPeak === undefined ||
          (snapshot.stats.audioPeak ?? 0) >= scenario.expectAudioPeak;
        const reconnectsOk =
          scenario.minReconnects === undefined || (snapshot.reconnects ?? 0) >= scenario.minReconnects;
        const ok =
          snapshot.currentTime >= scenario.expect.minTime &&
          snapshot.stats.frames >= scenario.expect.minFrames &&
          (snapshot.video.width > 0 || snapshot.canvas.width > 0) &&
          audioOk &&
          reconnectsOk &&
          (!scenario.expectWorker || snapshot.stats.decodeWorker === true);
        if (ok) break;
      }
    }
    await sleep(400);
  }

  let probe = null;
  if (scenario.probe) probe = await evaluate(scenario.probe);

  let ok;
  if (scenario.expectError) {
    ok = !!last?.error && String(last.error.message).includes(scenario.expectError);
  } else {
    ok =
      !!last &&
      !last.error &&
      last.currentTime >= scenario.expect.minTime &&
      last.stats.frames >= scenario.expect.minFrames &&
      (scenario.expectAudioPeak === undefined ||
        (last.stats.audioPeak ?? 0) >= scenario.expectAudioPeak) &&
      (scenario.minReconnects === undefined || (last.reconnects ?? 0) >= scenario.minReconnects) &&
      (!scenario.expectWorker || last.stats.decodeWorker === true) &&
      (!scenario.probe || !!probe?.ok);
  }

  return {
    name: scenario.name,
    ok,
    elapsedMs: Date.now() - started,
    probe,
    snapshot: last
      ? {
          currentTime: last.currentTime,
          duration: last.duration,
          decoder: last.decoder,
          reconnects: last.reconnects,
          tracks: last.tracks,
          video: last.video,
          canvas: last.canvas,
          stats: last.stats,
          error: last.error,
        }
      : null,
    logs: last?.logs,
  };
}

async function runChromeScenario(scenario, index) {
  const userDataDir = `/tmp/fluxkit-e2e-${process.pid}-${index}`;
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--mute-audio',
      '--no-first-run',
      '--no-default-browser-check',
      '--autoplay-policy=no-user-gesture-required',
      `--user-data-dir=${userDataDir}`,
      `--remote-debugging-port=${CDP_PORT}`,
      scenarioUrl(scenario),
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let chromeErr = '';
  chrome.stderr.on('data', (chunk) => {
    chromeErr += chunk.toString();
  });

  try {
    const page = await waitForDebugger();
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    const cdp = new Cdp(ws);
    await cdp.send('Runtime.enable');
    return await runWithEvaluator(scenario, (expression) => cdp.evaluate(expression));
  } finally {
    chrome.kill('SIGKILL');
    if (chromeErr && process.env.DEBUG_CHROME) console.error(chromeErr.slice(-2000));
    await sleep(300);
  }
}

async function runFirefoxScenario(driver, scenario) {
  await driver.navigate(scenarioUrl(scenario));
  return runWithEvaluator(scenario, (expression) => driver.evaluate(expression));
}

const FLV_FIXTURE = '/tmp/fluxkit-ws-flv.flv';

async function prepareFlvFixture() {
  try {
    await readFile(FLV_FIXTURE);
  } catch {
    const res = await fetch(
      'https://sf1-cdn-tos.huoshanstatic.com/obj/media-fe/xgplayer_doc_video/flv/xgplayer-demo-360p.flv',
    );
    if (!res.ok) throw new Error(`HTTP ${res.status} for the FLV fixture`);
    await writeFile(FLV_FIXTURE, new Uint8Array(await res.arrayBuffer()));
  }
}

/** G.711 A-law encoder (same table family as the runtime decoder). */
function alawEncode(sample) {
  let pcm = sample;
  let sign = (pcm >> 8) & 0x80;
  if (sign) pcm = -pcm;
  if (pcm > 32635) pcm = 32635;
  let exponent = 7;
  for (let mask = 0x4000; (pcm & mask) === 0 && exponent > 0; exponent--, mask >>= 1);
  const mantissa = (pcm >> (exponent + 3)) & 0x0f;
  return (sign | (exponent << 4) | mantissa) ^ 0x55;
}

/** Turn the AAC audio of the FLV fixture into a 1 kHz G.711 A-law tone. */
async function prepareToneFixture() {
  await prepareFlvFixture();
  const data = new Uint8Array(await readFile(FLV_FIXTURE));
  let offset = 13;
  while (offset + 15 <= data.length) {
    const type = data[offset];
    const size = (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3];
    const timestamp =
      ((data[offset + 4] << 16) | (data[offset + 5] << 8) | data[offset + 6] | (data[offset + 7] << 24)) >>> 0;
    if (offset + 11 + size + 4 > data.length) break;
    if (type === 8 && size >= 1) {
      data[offset + 11] = 0x72; // G.711 A-law, 8 kHz, 16-bit, mono
      const start = Math.round(timestamp * 8);
      for (let i = 0; i < size - 1; i++) {
        const t = (start + i) / 8000;
        data[offset + 12 + i] = alawEncode(Math.round(Math.sin(2 * Math.PI * 1000 * t) * 16000));
      }
    }
    offset += 11 + size + 4;
  }
  await writeFile(join(FIXTURE_DIR, 'g711-tone.flv'), data);
}

const server = await startServer();
const args = process.argv.slice(2);
const browserArg = args.find((arg) => arg.startsWith('--browser='));
const BROWSER = browserArg ? browserArg.slice('--browser='.length) : 'chrome';
const only = args.filter((arg) => !arg.startsWith('--'));
let selected = only.length > 0 ? scenarios.filter((s) => only.includes(s.name)) : scenarios;
if (BROWSER === 'firefox') selected = selected.filter((s) => s.firefox !== false);

if (
  selected.some(
    (s) =>
      s.name === 'hls-fmp4' ||
      s.name === 'hls-discontinuity' ||
      s.name === 'hls-abr' ||
      s.name === 'hls-tracks' ||
      s.name === 'canvas-seek' ||
      s.name === 'h264-high-software' ||
      s.name === 'h264-high-worker' ||
      s.name === 'llhls-parts' ||
      s.name === 'hls-aes128' ||
      s.name === 'hls-aes256' ||
      s.name.startsWith('hevc-'),
  )
) {
  const wants1080 = selected.some((s) => s.name.includes('1080p'));
  try {
    const prepared = await prepareFmp4Fixture({ hevc1080: wants1080 });
    if (wants1080 && !prepared.has1080) {
      selected = selected.filter((s) => !s.name.includes('1080p'));
    }
  } catch (err) {
    console.warn(`skipping hls-fmp4: could not build the fixture (${err.message})`);
    selected = selected.filter(
      (s) =>
        s.name !== 'hls-fmp4' &&
        s.name !== 'hls-discontinuity' &&
        s.name !== 'hls-abr' &&
        s.name !== 'hls-tracks' &&
        s.name !== 'canvas-seek' &&
        s.name !== 'h264-high-software' &&
        s.name !== 'h264-high-worker' &&
        s.name !== 'llhls-parts' &&
        s.name !== 'hls-aes128' &&
        s.name !== 'hls-aes256' &&
        !s.name.startsWith('hevc-'),
    );
  }
}

if (selected.some((s) => s.name === 'ws-flv' || s.name === 'g711-tone' || s.name === 'reconnect')) {
  try {
    await prepareFlvFixture();
  } catch (err) {
    console.warn(`skipping flv scenarios: could not build the fixture (${err.message})`);
    selected = selected.filter((s) => s.name !== 'ws-flv' && s.name !== 'g711-tone' && s.name !== 'reconnect');
  }
}

if (selected.some((s) => s.name === 'g711-tone')) {
  try {
    await prepareToneFixture();
  } catch (err) {
    console.warn(`skipping g711-tone: could not build the fixture (${err.message})`);
    selected = selected.filter((s) => s.name !== 'g711-tone');
  }
}

let failed = 0;
let geckodriver = null;
let firefoxDriver = null;
if (BROWSER === 'firefox') {
  geckodriver = await startGeckodriver();
  try {
    firefoxDriver = await startFirefoxDriver();
    console.log(`Firefox ${firefoxDriver.sessionId}`);
  } catch (err) {
    stopGeckodriver(geckodriver);
    throw err;
  }
}

try {
  for (let i = 0; i < selected.length; i++) {
    const scenario = selected[i];
    process.stdout.write(`\n=== ${scenario.name} (${scenario.decoder}) ===\n`);
    const result =
      BROWSER === 'firefox'
        ? await runFirefoxScenario(firefoxDriver, scenario)
        : await runChromeScenario(scenario, i);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) failed++;
  }
} finally {
  if (firefoxDriver) await firefoxDriver.close();
  stopGeckodriver(geckodriver);
}

server.close();
console.log(
  failed === 0
    ? `\nE2E (${BROWSER}): all scenarios passed`
    : `\nE2E (${BROWSER}): ${failed} scenario(s) failed`,
);
process.exit(failed === 0 ? 0 : 1);
