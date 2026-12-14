# FluxKit

[![CI](https://github.com/chipmunk-9/fluxkit-player/actions/workflows/ci.yml/badge.svg)](https://github.com/chipmunk-9/fluxkit-player/actions/workflows/ci.yml)

[中文](./README.md) · [Live demo](https://chipmunk-9.github.io/fluxkit-player/) · [Usage guide](./docs/USAGE.md) · [Architecture](./docs/architecture.md) · [Test report](./docs/TEST-REPORT.md)

> **One player for every stream.** Low-latency web playback for HTTP-FLV,
> WS-FLV, MP4, HTTP-FMP4 and HLS, with H.264/H.265 hardware decoding and a
> WASM software fallback.

`fluxkit-player` is a zero-runtime-dependency TypeScript video library. It
demuxes the container, normalizes the timeline, muxes fMP4 when needed, then
hands frames to **MSE** (native hardware decode), **WebCodecs**, or a **WASM
software decoder** — and only then falls back to a plain `<video>`.

- Package: **`fluxkit-player`** · Class / global: `FluxKit`
- ESM + UMD + full TypeScript types
- Tested in Chrome 154 and Firefox 158 (28 E2E scenarios each)

[![FluxKit live demo](docs/assets/demo.jpg)](https://chipmunk-9.github.io/fluxkit-player/)

---

## Features

|                       |                                                                                                             |
| --------------------- | ----------------------------------------------------------------------------------------------------------- |
| **Protocols**         | HTTP-FLV, WS-FLV, MP4, HTTP-FMP4, HLS (TS / fMP4)                                                           |
| **Codecs**            | H.264, H.265, AAC, MP3 (FLV), G.711 A-law/μ-law (FLV)                                                       |
| **Hardware decode**   | MSE native / WebCodecs `prefer-hardware`                                                                    |
| **Software fallback** | H.265 via `libde265` WASM, Baseline H.264 via `h264bsd` WASM                                                |
| **Low latency**       | ~200–500 ms fragments, live catch-up, buffer trimming                                                       |
| **Robustness**        | MSE → WebCodecs → WASM → native, Content-Type correction, 4xx fast-fail                                     |
| **HLS**               | master playlist, alternate audio, byte ranges, live, discontinuity, LL-HLS, AES-128/256-GCM, ABR, subtitles |
| **Built-in controls** | play/pause, stop, progress, volume, screenshot, recording, fullscreen                                       |

## Install

```bash
npm install fluxkit-player

# optional WASM software decoding
npm install @yume-chan/libde265 @yume-chan/h264bsd
```

## Quick start

```ts
import { FluxKit } from 'fluxkit-player';

const player = new FluxKit('#stage', {
  decoder: 'auto',
  autoplay: true,
  muted: true,
});

player.on('stats', (s) => {
  console.log(s.protocol, s.decoder, s.fps, s.kbps, s.latency);
});

await player.load('https://example.com/live/room1.flv');
```

```html
<div id="stage" style="width: 960px; aspect-ratio: 16/9; background: #000"></div>
```

`FluxKit` creates a `<video>` (MSE) and a `<canvas>` (WebCodecs/software) inside
the container automatically.

### Browser (UMD)

```html
<script src="./dist/fluxkit.umd.cjs"></script>
<script>
  const { FluxKit } = window.FluxKit;
  const player = new FluxKit('#stage', { autoplay: true, muted: true });
  player.load('/live/stream.flv');
</script>
```

> H.265 / WASM dependencies are not fetched from a CDN. When using the UMD
> build directly, deploy the `@yume-chan/libde265`, `@yume-chan/h264bsd` and
> `@enaium/openh264-kmp` `.mjs` / `.wasm` files locally and point an import
> map or `softDecode.loaders` at them.

## Decoder negotiation

```
MSE → WebCodecs → WASM software → native <video>
```

Force a path with `decoder: 'mse' | 'webcodecs' | 'software' | 'native'`.
The active path is reported by the `ready` event and `stats.decoder`.

H.265 availability depends on the platform (Windows HEVC extension + GPU,
macOS, Android). On Linux desktop Chrome it usually falls back to the WASM
decoder:

```ts
const player = new FluxKit('#stage', {
  softDecode: {
    loaders: {
      hevc: () => import('@yume-chan/libde265'),
      avc: () => import('@yume-chan/h264bsd'),
    },
  },
});
```

### Software decode in a Worker (recommended)

Software decoding runs on the main thread by default. For 720p/1080p, move it
to a module worker:

```js
// soft-worker.js
import { installSoftWorker } from 'fluxkit-player';
installSoftWorker(self);
```

```ts
const player = new FluxKit('#stage', {
  decoder: 'software',
  softDecode: {
    worker: '/soft-worker.js', // or () => new Worker(...)
    modules: {
      hevc: '/vendor/libde265/libde265.mjs',
      avc: '/vendor/h264bsd/h264bsd.mjs',
    },
  },
});
```

Decoding and YUV→RGBA happen in the worker; the main thread only draws the
transferred `ImageBitmap` frames on a 2D canvas, so screenshots and recording
keep working. `stats.decodeWorker` reports whether the worker path is active.
If worker startup fails, the player falls back to the main thread automatically.

## Built-in controls

```ts
const player = new FluxKit('#stage', { controls: true });
```

An overlay bar adds play/pause, stop, a VOD progress bar (LIVE badge for live,
click to jump to the edge), volume/mute, playback rate, Picture-in-Picture,
screenshot, WebM recording and fullscreen. It auto-hides while playing, shows a
spinner while loading and a toast on errors; keyboard: Space/K, arrows, M, F.

```ts
const image = await player.snapshot(); // Blob
player.startRecording();
const video = await player.stopRecording(); // Blob | null
```

## Live reconnect

Live streams reconnect automatically with exponential backoff
(`retry.maxRetries`, `retry.delay`, `retry.maxDelay`). Disable it with
`autoReconnect: false`; force VOD semantics (e.g. an FLV file over WS) with
`live: false`. HTTP-FLV over a response with a finite `Content-Length` and HLS
playlists with `ENDLIST` are detected as VOD automatically.

```ts
player.on('reconnecting', ({ attempt, max, delay }) => {
  console.log(`reconnect ${attempt}/${max} in ${delay}ms`);
});
player.on('reconnected', () => console.log('live edge restored'));
```

## API summary

| Method                                 |                                                 |
| -------------------------------------- | ----------------------------------------------- |
| `load(url, { startTime? })`            | Load and resolve when the first track is ready  |
| `play()` / `pause()`                   | Playback (also for canvas renderers)            |
| `seek(ms)`                             | Seek; HLS VOD restarts from the nearest segment |
| `stop()` / `destroy()`                 | Stop (reusable) / destroy                       |
| `setVolume(v)` / `setMuted(b)`         | Audio (also Web Audio side channel)             |
| `setDecoderMode(mode)`                 | Applies on the next `load()`                    |
| `seekToLive()`                         | Jump to the live edge                           |
| `setPlaybackRate(rate)`                | Playback rate (MSE / native / canvas)           |
| `setQuality(bandwidth \| 'auto')`      | Select an HLS variant / resume ABR              |
| `selectAudioTrack(id)`                 | Switch HLS alternate audio                      |
| `selectSubtitleTrack(id \| null)`      | Enable/disable HLS WebVTT subtitles             |
| `togglePictureInPicture()`             | Picture-in-Picture (MSE / native / canvas)      |
| `snapshot()`                           | Capture the current frame as a Blob             |
| `startRecording()` / `stopRecording()` | Record WebM (video + audio)                     |
| `toggleFullscreen()`                   | Fullscreen the container                        |
| `on/once/off`                          | Typed events                                    |

Options: `decoder`, `protocol`, `autoplay`, `muted`, `loop`, `volume`,
`controls`, `logLevel`, `allowNativeFallback`, `hardwareAcceleration`,
`segmentDuration`, `liveBufferTarget`, `catchUp`, `retry`, `autoReconnect`,
`live`, `timeout`, `headers`, `hls`, `webcodecs`, `softDecode`. HLS ABR:
`hls.abr`, `hls.abrLowBuffer`, `hls.abrHighBuffer`.

Events: `ready`, `loaded`, `loading`, `metadata`, `stats`, `error`, `ended`,
`seeked`, `play`, `pause`, `reconnecting`, `reconnected`, `qualitychange`, `audiochange`, `subtitlechange`, `log`.

Read-only: `currentTime`, `duration`, `paused`, `volume`, `isLive`,
`isStopped`, `isLoading`, `playbackRate`, `variantBandwidth`, `audioTracks`, `subtitleTracks`, `currentProtocol`, `decoderMode`,
`stats`, `videoElement`, `canvasElement`, `mediaTracks`.

## Live reconnect

Live streams (HTTP-FLV / WS-FLV / HLS live) reconnect automatically after a
mid-stream drop with exponential backoff (`retry.maxRetries`, `retry.delay`,
`retry.maxDelay`). Disable with `autoReconnect: false`; force VOD semantics with
`live: false` (e.g. an FLV file over WebSocket). Events: `reconnecting`,
`reconnected`; after the retry budget the player emits `RECONNECT_FAILED`.

A finite HTTP `Content-Length` is treated as VOD, so FLV files do not loop.

## Documentation

- [Usage guide (中文)](./docs/USAGE.md) — protocols, React/Vue, audio, troubleshooting
- [Architecture](./docs/architecture.md) — pipeline, fMP4, timeline, decoders
- [Test report](./docs/TEST-REPORT.md) — 82 unit tests, 28 Chrome + 28 Firefox E2E scenarios
- [Changelog](./CHANGELOG.md)

## Known limitations

- HLS AES-128 requires WebCrypto (HTTPS or localhost).
- MP4 requires faststart for the MSE path (native fallback otherwise).
- Software H.264 uses h264bsd for Baseline and OpenH264 for Main/High.
- Dolby `ac-3` / `ec-3` is not supported.
- G.711 is decoded at 8 kHz.

## License

MIT © FluxKit contributors
