# Changelog

All notable changes to FluxKit are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.15] — 2026-12-14

### Fixed

- Avoid the `const location` TDZ crash in the bundled OpenH264 glue when the
  UMD build defines `import.meta.url`.
- Reuse a single `OPENH264_WASM_URL`, removing the duplicated inlined OpenH264
  WASM payload (~500 KB smaller build).

## [0.1.14] — 2026-12-14

### Changed

- WASM H.265/H.264 decoders are now bundled into `dist`; the optional peer
  dependencies were removed. `npm i fluxkit-player` is self-contained and no
  longer requires a second install or CDN URLs.
- The UMD build inlines the decoders as well, so a single local
  `fluxkit.umd.cjs` works without import maps.

## [0.1.13] — 2026-12-14

### Changed

- Examples and docs now load FluxKit and optional WASM decoders from local
  files / import maps instead of unpkg/jsdelivr CDN URLs.

## [0.1.12] — 2026-12-14

### Fixed

- HTTP-FLV connections that stop receiving data now hit a read-idle watchdog
  and surface `HTTP_TIMEOUT` instead of freezing forever.
- HLS recovery classification is narrowed to network/HTTP/decrypt failures;
  internal programming errors are no longer hidden as recoverable.
- HLS recovery counters reset after a successful segment, and seek/preview
  overlays are guarded by the active load generation.
- Worker HEVC frames release the libde265 image only after the `ImageBitmap`
  has been produced, avoiding dangling zero-copy plane views.
- MSE gap detection also runs on `waiting` / `stalled`, not only the 1 s stats
  tick.

## [0.1.11] — 2026-12-10

### Fixed

- `stop()` / `destroy()` no longer reject a pending ready promise with
  `playback stopped`, which could surface as an uncaught promise when the user
  pressed the stop button during a load.

## [0.1.10] — 2026-12-10

### Changed

- Recoverable HLS segment/network failures no longer stop playback or emit a
  fatal error. Software/canvas paths skip the failed segment, reset to the next
  keyframe and keep the last frame visible; MSE retries briefly and then jumps
  the resulting buffer gap.
- Software decoder errors reset the decoder, drop the corrupt backlog and wait
  for the next keyframe instead of blacking out or surfacing an error.

## [0.1.9] — 2026-12-10

### Changed

- Software-decode Worker now converts YUV→RGBA on an OffscreenCanvas WebGL
  shader and keeps decoded planes in WASM memory instead of copying them,
  raising 2K HEVC playback from roughly 13fps to 24–25fps on the test machine.

## [0.1.8] — 2026-12-10

### Fixed

- HTTP playlist/segment timeouts now surface as `HTTP_TIMEOUT` with the URL
  instead of leaking the browser's bare `signal is aborted without reason`
  AbortError.

## [0.1.7] — 2026-12-10

### Added

- Demo: local CORS/Range proxy (`npm run proxy`) for HTTP cameras, including
  HLS playlist rewriting, plus a visible version badge and a proxy toggle.

### Fixed

- `FluxKit.version` is now injected from `package.json` at build time instead
  of being hardcoded to `0.1.0`.

## [0.1.6] — 2026-12-10

### Changed

- Prefer native HEVC playback for MP4 when the browser reports support,
  instead of falling straight back to the WASM decoder.
- Try canonical HEVC codec strings (`hvc1.*.B0`, `hev1.*.B0`) for MSE and
  WebCodecs support checks, so platform/hardware decoders are not rejected
  because of an exact hvcC constraint suffix.

## [0.1.5] — 2026-12-01

### Added

- `previewFirstFrame` option and per-load `load(url, { previewFirstFrame: true })`:
  decode and display the first frame, then stay paused without emitting a
  `play` event or starting audio. Works for MSE, native, WebCodecs and
  software renderers.

### Fixed

- `load(url, { autoplay: false })` is now honored; the per-load option was
  previously ignored in favor of the constructor setting.

## [0.1.4] — 2026-11-30

### Fixed

- Preserve H.264 negative composition offsets (`PTS < DTS`) instead of
  clamping them to the decode time. B-frame HLS TS streams (for example the
  Unified Streaming Tears of Steel sample) no longer judder or drop frames.
- Use the real 33-bit MPEG-TS wrap constants (`0x100000000` /
  `0x200000000`) instead of `1 << 32` / `1 << 33`, which JavaScript treats as
  `1` / `2` and which shifted timestamps by two ticks on every PES.

## [0.1.3] — 2026-11-30

### Fixed

- MPEG-TS video access units were stamped with the next PES packet's
  PTS/DTS, which scrambled B-frame timing and caused steady frame drops
  (visible as 60 fps judder) on HLS TS streams.
- Dragging the progress bar no longer restarts the HLS source on every
  `pointermove`; the seek is committed once on release.
- HLS VOD seeks now freeze the last decoded frame over the player while the
  new segment loads, instead of showing a black screen.

## [0.1.2] — 2026-11-30

### Added

- Interactive GitHub Pages demo at <https://chipmunk-9.github.io/fluxkit-player/>,
  built with `npm run build:demo`; supports `?url=` and `?decoder=` deep links.

### Changed

- The playback-rate control is now a compact accessible menu with keyboard
  navigation instead of a native `<select>`.
- `package.json` now carries `repository`, `homepage` and `bugs` metadata, so
  npm links back to GitHub and the live demo.

## [0.1.1] — 2026-11-30

### Added

- Software decode in a module Worker (`softDecode.worker` + `softDecode.modules`):
  decoding and YUV→RGBA run off the main thread, frames arrive as
  `ImageBitmap` via `OffscreenCanvas`; automatic main-thread fallback.
- `installSoftWorker()` worker bootstrap and `stats.decodeWorker`.
- HTTP-FLV VOD duration from `onMetaData` (progress bar works for FLV files).
- Live reconnect: exponential backoff on mid-stream drops, `reconnecting` /
  `reconnected` events, `autoReconnect` and `live` options, finite
  Content-Length → VOD detection.
- Controls: Picture-in-Picture, playback rate, loading spinner, error toast,
  clickable LIVE badge (jump to the live edge).
- Player: `seekToLive()`, `setPlaybackRate()`, `togglePictureInPicture()`,
  `isStopped`, `isLoading`, `playbackRate`; `loading` event.
- `stop()` followed by `play()` reloads the last URL.
- Canvas renderers (WebCodecs / WASM) now support HLS VOD seek, playback rate
  (audio rescheduling) and Picture-in-Picture via `canvas.captureStream()`.
- HLS alternate audio tracks: `audioTracks`, `selectAudioTrack()`,
  `audiochange`; WebVTT subtitles: `subtitleTracks`, `selectSubtitleTrack()`,
  DOM overlay with `X-TIMESTAMP-MAP` support, `subtitlechange`.
- H.264 Main/High software decoding via the optional OpenH264 WASM backend
  (`@enaium/openh264-kmp`), including Worker decoding; Baseline still uses
  h264bsd.
- HLS ABR: automatic variant switching by buffer/throughput, manual
  `player.setQuality(bandwidth | 'auto')`, `qualitychange` event and
  `stats.variantBandwidth`; in-place switching at segment boundaries with MSE
  reconfiguration (no reload). Live HLS starts at the live edge.
- HLS AES-256-GCM: WebCrypto AES-GCM decryption of `IV || ciphertext || tag`
  segments and LL-HLS parts.
- HLS AES-128: WebCrypto AES-CBC/PKCS#7 decryption for Media Segments and
  LL-HLS Partial Segments, key caching, explicit `IV` and media-sequence IV,
  `KEYFORMAT=identity`.
- LL-HLS: `EXT-X-PART-INF`, `EXT-X-PART`, blocking playlist reload
  (`_HLS_msn` / `_HLS_part`) and partial-segment playback; completed segments
  whose parts were already played are not fetched twice.
- HLS `EXT-X-DISCONTINUITY` / `EXT-X-DISCONTINUITY-SEQUENCE`: timestamps are
  rebased at the discontinuity instead of jumping or collapsing; a changed
  `EXT-X-MAP` init segment is loaded mid-playlist.
- HLS segment and playlist reload retries (3 attempts) for flaky live streams.
- Live MSE buffer trimming (30 s behind the playhead).
- Live software decode resyncs at the next usable keyframe when more than 1 s
  behind, and drops stale frames before presentation, so latency stays bounded
  instead of growing without limit.
- Recording falls back to MP4 mime types on browsers without WebM.

### Fixed

- HLS live playlist/cue memory pruning for long-running streams.
- Source generation guards so callbacks from an old load cannot mutate a new stream.
- Native-fallback failures now surface as player errors instead of unhandled rejections.
- PiP capture is cleaned up on load/restart; canvas rate/PiP controls are visible.
- ABR skips variants with a different video codec family; removed HLS keys are cleared.
- Permanent AES/key/decrypt errors no longer trigger reconnect loops.
- Canvas VOD `ended` detection is load-scoped and bounded.
- Subtitles retry/timeout on live playlists and prune old cues.
- MP3 fMP4 `esds`/mime and WebCodecs audio configuration corrected.
- MSE track reconfiguration no longer updates state before codec compatibility checks.

### Changed

- Cross-browser E2E: Chrome (CDP) and Firefox 158 (geckodriver / WebDriver),
  28 scenarios each, including MSE/WebCodecs, WASM software decode, LL-HLS,
  AES-128, controls, reconnect and 1080p benchmarks.
- Worker software decode uses fixed-point YUV→RGBA lookup tables and reuses the
  `ImageData` buffer (~1.4× faster conversion, no per-frame 8 MB allocation).
- Standardized tooling: ESLint + Prettier, coverage, CI and release workflows,
  third-party notices, security/contributing docs.

### Known limitations

- HLS `SAMPLE-AES` and DRM (Widevine / FairPlay / PlayReady) are not implemented.
- Dolby `ac-3` / `ec-3` audio is not supported.
- MP4 requires faststart (`moov` before `mdat`) for the MSE path.
- HLS AES-128 / AES-256-GCM require a WebCrypto secure context.
- OpenH264 covers 8-bit H.264 Main/High; High 10-bit / 4:2:2 may be rejected.
- G.711 is decoded at 8 kHz; FLV header sample-rate fields are ignored.

## [0.1.0] — 2026-11-26

### Added

- Web player for **HTTP-FLV**, **WS-FLV**, **MP4**, **HTTP-FMP4** and **HLS**
  (TS and fMP4), with H.264 / H.265 playback.
- Decoder negotiation: **MSE → WebCodecs → WASM software → native `<video>`**.
- Self-contained demuxers: FLV (AVC, HEVC, AAC, MP3, G.711), MP4/fMP4, MPEG-TS.
- Own fragmented-MP4 muxer (`ftyp + moov + moof + mdat`) with per-track init
  segments.
- Low-latency pipeline: keyframe-aligned segmentation, live catch-up, buffer
  trimming.
- **WASM software fallback**: H.265 via `@yume-chan/libde265`, Baseline H.264
  via `@yume-chan/h264bsd`; YUV → WebGL rendering, audio-clock sync.
- **G.711 A-law / μ-law** audio (FLV and fMP4 `alaw`/`ulaw`), with a Web Audio
  side channel when MSE cannot mux it.
- HLS: master playlist, variants, `EXT-X-MAP`, alternate audio (`EXT-X-MEDIA`),
  byte ranges, live reload.
- Robustness: Content-Type sniffing and protocol correction, 4xx fast-fail with
  server error messages, throughput/reconnect retry policy, monotonic timeline.
- Typed event API, stats (fps/bitrate/buffer/latency/frames), `mediaTracks`.
- Built-in overlay controls (`controls: true`): play/pause, stop, progress,
  volume, screenshot, WebM recording and fullscreen, with keyboard shortcuts.
- Public `snapshot()`, `startRecording()`, `stopRecording()`,
  `toggleFullscreen()`, `isRecording`, `muted`.
- 34 unit tests and 13 Chrome end-to-end scenarios (release 0.1.0).
- Audio diagnostics: `stats.audioPeak` / `audioState` / `audioVolume` / `audioPath`
  (peak scan is alias-free and held for 3 s), plus a 1 kHz G.711 E2E fixture.

### Removed

- RTSP / RTMP support and the WebSocket tunnel example. Browsers cannot open raw
  TCP sockets; the supported low-latency HTTP/WS path is HTTP-FLV / WS-FLV.
