# FluxKit · 流光

[![npm](https://img.shields.io/npm/v/fluxkit-player.svg)](https://www.npmjs.com/package/fluxkit-player)
[![CI](https://github.com/chipmunk-9/fluxkit-player/actions/workflows/ci.yml/badge.svg)](https://github.com/chipmunk-9/fluxkit-player/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/fluxkit-player.svg)](./LICENSE)
[![bundle](https://img.shields.io/bundlephobia/minzip/fluxkit-player.svg)](https://bundlephobia.com/package/fluxkit-player)

[English](./README.en.md) · [在线演示](https://chipmunk-9.github.io/fluxkit-player/) · [使用指南](./docs/USAGE.md) · [架构](./docs/architecture.md) · [测试报告](./docs/TEST-REPORT.md)

> **一个播放器，所有流媒体。**
> 在浏览器里播放 HTTP-FLV、WS-FLV、MP4、HTTP-FMP4、HLS，H.264 / H.265 优先走硬件解码，失败时自动回退到 WASM 软解。

`FluxKit` 是一个零运行时依赖的 TypeScript 视频播放库。它自己完成解封装（demux）、
时间线规整、fMP4 封装，再把数据交给 **MSE**（浏览器原生硬解）、
**WebCodecs**（`VideoDecoder`，同样优先硬解）或 **WASM 软解**，最后才回退到
浏览器原生 `<video>`。

- 包名：**`fluxkit-player`** · 类 / 全局变量：`FluxKit` · 中文名：**流光 Kit**
- ESM / UMD 双格式，完整 TypeScript 类型
- Chrome 154 / Firefox 158 真实浏览器矩阵，各 28 个 E2E 场景
- 软解是可选依赖：不装也不影响 H.264 的 MSE 播放

[![FluxKit 在线演示](docs/assets/demo.jpg)](https://chipmunk-9.github.io/fluxkit-player/)

---

## 目录

- [为什么叫 FluxKit](#为什么叫-fluxkit)
- [特性](#特性)
- [协议与解码矩阵](#协议与解码矩阵)
- [安装与快速开始](#安装与快速开始)
- [架构](#架构)
- [API](#api)
  - [构造参数](#构造参数)
  - [方法](#方法)
  - [事件](#事件)
  - [统计信息](#统计信息)
- [解码路径与软解](#解码路径与软解)
- [已知限制](#已知限制)
- [开发](#开发)
- [许可证](#许可证)

---

## 为什么叫 FluxKit

**Flux** = 流、通量；**Kit** = 套件。视频的本质是一段持续流动的数据，
这个库做的就是把「流」接住、拆开、再喂给浏览器的解码器。中文名「流光」，
取「流」与「光」（画面）之意。

```ts
import { FluxKit } from 'fluxkit-player';

const player = new FluxKit('#stage', { decoder: 'auto' });
await player.load('https://example.com/live/room1.flv');
```

## 特性

|                |                                                                             |
| -------------- | --------------------------------------------------------------------------- |
| **协议**       | HTTP-FLV、WS-FLV、MP4、HTTP-FMP4、HLS（TS / fMP4）                          |
| **编码**       | H.264 (AVC)、H.265 (HEVC)、AAC、MP3（FLV）、G.711 A-law/μ-law（FLV 摄像机） |
| **硬解**       | MSE 原生硬解 / WebCodecs `prefer-hardware`                                  |
| **软解回退**   | H.265 走 libde265；H.264 Baseline 走 h264bsd；Main/High 走 OpenH264         |
| **低延迟**     | 边下边解，fMP4 分片可低至 200–500 ms；直播自动追帧                          |
| **零依赖**     | 运行时无第三方依赖，全部自研（软解模块按需加载）                            |
| **容错**       | MSE → WebCodecs → 软解 → 原生 `<video>` 自动降级；直播断线重连              |
| **HLS 完整性** | TS / fMP4、主播放列表、独立音轨、字节范围、直播/VOD、断点重排、LL-HLS PART  |
| **内置控制条** | 播放/暂停、停止、进度、音量、截图、录制、全屏，一行配置开启                 |
| **类型**       | 100% TypeScript，导出全部 demux/codec/软解工具                              |

## 协议与解码矩阵

### 容器 / 协议

| 容器 / 协议     | 传输方式     | 状态 | 备注                                         |
| --------------- | ------------ | :--: | -------------------------------------------- |
| HTTP-FLV        | `fetch` 流式 |  ✅  | 最常见的低延迟直播方案                       |
| WS-FLV          | WebSocket    |  ✅  | 纯二进制帧                                   |
| MP4             | HTTP         |  ✅  | faststart / moov 前置；moov 在尾部时回退原生 |
| HTTP-FMP4       | HTTP         |  ✅  | 流式解析 `moof` / `mdat`，首帧即播           |
| HLS (TS)        | HTTP         |  ✅  | VOD + 直播、主播放列表、字节范围、不连续重排 |
| HLS (fMP4)      | HTTP         |  ✅  | `EXT-X-MAP`（含中途切换）、独立音轨          |
| HLS AES-128/GCM | HTTP         |  ✅  | AES-128-CBC / AES-256-GCM，支持 KEY/IV 轮换  |
| MPEG-DASH       | —            |  ❌  | 不在 v0.1 范围                               |

### 解码路径

| 编码              | MSE（硬解） | WebCodecs（硬解） |  WASM 软解  | 原生 `<video>` |
| ----------------- | :---------: | :---------------: | :---------: | -------------- |
| H.264 Baseline    |     ✅      |        ✅         | ✅ h264bsd  | ✅             |
| H.264 Main / High |     ✅      |        ✅         | ✅ OpenH264 | ✅             |
| H.265 / HEVC      | 取决于平台  |    取决于平台     | ✅ libde265 | 取决于平台     |

`decoder: 'auto'` 会按 **MSE → WebCodecs → WASM 软解 → 原生** 的顺序协商，
第一个能用的路径胜出。

### 音频

| 编码                | 播放方式                                                        |
| ------------------- | --------------------------------------------------------------- |
| AAC                 | MSE（`mp4a`）或 WebCodecs `AudioDecoder`                        |
| MP3                 | WebCodecs `AudioDecoder`                                        |
| G.711 A-law / μ-law | JS 解码 + Web Audio；MSE 不支持时自动走旁路（FLV 与 fMP4 均可） |

G.711 是 IP 摄像机最常见的音频（8 kHz 单声道）。它在 MSE 里没有对应
`SourceBuffer`，FluxKit 会用 **MSE 播视频 + Web Audio 播 G.711** 的混合方式，
并按 `video.currentTime` 对齐音频，避免音画不同步。

## 安装与快速开始

```bash
npm install fluxkit-player

# 需要软解时再装（可选）：
npm install @yume-chan/libde265 @yume-chan/h264bsd @enaium/openh264-kmp
```

### ESM

```ts
import { FluxKit } from 'fluxkit-player';

const player = new FluxKit('#stage', {
  decoder: 'auto', // 'auto' | 'mse' | 'webcodecs' | 'software' | 'native'
  autoplay: true,
  muted: true, // 浏览器自动播放策略要求静音
  controls: true, // 画面内控制条（播放/进度/截图/录制/全屏）
  liveBufferTarget: 1.5, // 直播目标缓冲（秒），超过会轻微加速追帧
  segmentDuration: 500, // MSE 分片时长（毫秒），越小延迟越低
});

player.on('stats', (s) => {
  console.log(`${s.protocol} ${s.decoder} ${s.fps}fps ${s.kbps}kbps 延迟 ${s.latency}s`);
});
player.on('error', (e) => console.error(e));

await player.load('https://example.com/live/room1.flv');
```

### `<script>` 直接引入

```html
<script src="./dist/fluxkit.umd.cjs"></script>
<script>
  // UMD 全局是所有导出的命名空间，播放器类在 .FluxKit 上
  const { FluxKit } = window.FluxKit;

  const player = new FluxKit('#stage', { decoder: 'auto', muted: true });
  player.load('/live/stream.flv');
</script>
```

> H.265 / WASM 软解依赖不会从 CDN 拉取。直接使用 UMD 时，请把
> `@yume-chan/libde265`、`@yume-chan/h264bsd`、`@enaium/openh264-kmp`
> 的 `.mjs` / `.wasm` 部署到自己的静态目录，并用 import map 或
> `softDecode.loaders` 指向本地文件。

### 播放各种源

```ts
await player.load('https://cdn.example.com/vod/movie.mp4');
await player.load('https://cdn.example.com/live/index.m3u8');
await player.load('https://cdn.example.com/live/stream.fmp4');
await player.load('wss://cdn.example.com/live/stream.flv'); // WS-FLV
```

### 原生 `<video>` / `<canvas>`

```ts
const player = new FluxKit(document.querySelector('video')!, options);
// WebCodecs / 软解模式会自动在同级容器创建一个 canvas 覆盖层
```

传入 `div` 最省心：FluxKit 会创建 `<video>` 和 `<canvas>` 并叠放。

## 架构

```
                       ┌──────────────────────────────────────────┐
  URL ──► 协议探测 ──► │ Source                                   │
                       │  HttpStream / WsStream / HlsSource       │
                       └───────────────┬──────────────────────────┘
                                       │ bytes
                       ┌───────────────▼──────────────────────────┐
                       │ Demuxer                                  │
                       │  FLV · MP4/fMP4 · MPEG-TS                │
                       │  → Track[] + Sample[]（统一 AVCC）        │
                       └───────────────┬──────────────────────────┘
                                       │ samples
                       ┌───────────────▼──────────────────────────┐
                       │ Timeline（归零 / 单调 DTS / 33-bit wrap） │
                       └───────────────┬──────────────────────────┘
                                       │
                       ┌───────────────▼──────────────────────────┐
                       │ Segmenter（按关键帧切 500ms 分片）        │
                       └───────┬──────────────┬───────────────────┘
                               │              │
                ┌──────────────▼───┐   ┌──────▼────────────────────┐
                │ MSE Renderer     │   │ WebCodecs Renderer        │
                │ fMP4 → SourceBuffer │ VideoDecoder → canvas    │
                │ <video> 原生硬解  │   │ AudioDecoder → WebAudio   │
                └──────────────────┘   └──────┬────────────────────┘
                                              │ 都不支持
                                       ┌──────▼────────────────────┐
                                       │ Software Renderer (WASM)  │
                                       │ libde265 / h264bsd /      │
                                       │ OpenH264                  │
                                       │ YUV → WebGL → canvas      │
                                       └───────────────────────────┘
```

关键设计：

1. **统一样本格式**：所有 demuxer 输出 4 字节长度前缀（AVCC）的访问单元，
   音频输出裸 AAC 帧 + `AudioSpecificConfig`。上层完全协议无关。
2. **自研 fMP4 muxer**：`ftyp + moov (mvex)` 初始化段与 `moof + mdat` 媒体段，
   每个 SourceBuffer 单轨初始化，规避 MSE 的跨轨约束。
3. **时间线归一化**：任何流的任意起始 PTS 都会归零；DTS 强制单调递增，
   MSE 不会因为非单调时间戳卡死。
4. **解码器协商**：先问 `MediaSource.isTypeSupported()`，再问
   `VideoDecoder.isConfigSupported()`，再加载 WASM 解码器，最后才回退 `<video src>`。
5. **软解播放时钟**：软解帧按 PTS 排队，优先跟随音频时钟（Web Audio），
   解码队列有上限（默认 4 帧），直播落后时丢弃过期帧。
6. **音频旁路**：MSE 不能封装的音频（G.711）由 Web Audio 单独播放，
   并把 `video.currentTime` 作为调度时钟；`muted` 同时作用于视频和 Web Audio。

更多细节见 [docs/architecture.md](docs/architecture.md)。

文档索引：[使用指南](docs/USAGE.md) · [架构](docs/architecture.md) ·
[测试报告](docs/TEST-REPORT.md) · [发布说明](docs/PUBLISHING.md) ·
[更新日志](CHANGELOG.md) · [English README](README.en.md)。

## API

### 构造参数

```ts
new FluxKit(target, options?)
```

`target`：CSS 选择器、容器 `HTMLElement`、`HTMLVideoElement` 或 `HTMLCanvasElement`。

| 选项                        | 类型                                                                         | 默认                | 说明                                                        |
| --------------------------- | ---------------------------------------------------------------------------- | ------------------- | ----------------------------------------------------------- |
| `decoder`                   | `'auto' \| 'mse' \| 'webcodecs' \| 'software' \| 'native'`                   | `'auto'`            | 解码路径                                                    |
| `protocol`                  | `Protocol \| 'auto'`                                                         | `'auto'`            | 强制协议，默认按 URL / Content-Type 探测                    |
| `controls`                  | `boolean \| { autoHide?, screenshot?, record?, fullscreen?, downloadName? }` | `false`             | 画面内控制条                                                |
| `autoplay`                  | `boolean`                                                                    | `true`              | 首帧后自动播放                                              |
| `previewFirstFrame`         | `boolean`                                                                    | `false`             | 只显示首帧并保持暂停，适合预览/缩略图播放器                 |
| `muted`                     | `boolean`                                                                    | `true`              | 静音（自动播放策略）                                        |
| `loop`                      | `boolean`                                                                    | `false`             | 循环                                                        |
| `volume`                    | `number`                                                                     | `1`                 | 音量 0–1                                                    |
| `logLevel`                  | `'silent' \| 'error' \| 'warn' \| 'info' \| 'debug'`                         | `'warn'`            | 日志级别                                                    |
| `logger`                    | `(level, msg, ...args) => void`                                              | —                   | 自定义日志输出                                              |
| `allowNativeFallback`       | `boolean`                                                                    | `true`              | 解码失败时回退原生播放                                      |
| `hardwareAcceleration`      | `'prefer-hardware' \| 'prefer-software' \| 'no-preference'`                  | `'prefer-hardware'` | WebCodecs 偏好                                              |
| `segmentDuration`           | `number`                                                                     | `500`               | MSE 分片目标时长（ms）                                      |
| `liveBufferTarget`          | `number`                                                                     | `1.5`               | 直播目标缓冲（秒）                                          |
| `catchUp`                   | `boolean`                                                                    | `true`              | 落后时自动 1.06× 追帧                                       |
| `retry`                     | `{ maxRetries, delay, maxDelay }`                                            | `3 / 1000 / 8000`   | HTTP 连接 / 直播重连参数                                    |
| `autoReconnect`             | `boolean`                                                                    | `true`              | 直播中断自动重连（指数退避）                                |
| `live`                      | `boolean`                                                                    | 自动                | 强制直播/点播语义；默认按 Content-Length / HLS ENDLIST 判断 |
| `timeout`                   | `number`                                                                     | `10000`             | 连接 / 握手超时（ms）                                       |
| `headers`                   | `Record<string,string>`                                                      | `{}`                | HTTP 请求头                                                 |
| `hls.mode`                  | `'demux' \| 'native'`                                                        | `'demux'`           | HLS 走自研管线或原生                                        |
| `hls.maxBandwidth`          | `number`                                                                     | —                   | 主播放列表码率上限                                          |
| `hls.abr`                   | `boolean`                                                                    | `true`              | 多码率主播放列表自动切码率（MSE 路径）                      |
| `hls.abrLowBuffer`          | `number`                                                                     | `2`                 | 缓冲低于该值且吞吐不足时降码率（秒）                        |
| `hls.abrHighBuffer`         | `number`                                                                     | `8`                 | 缓冲高于该值且吞吐足够时升码率（秒）                        |
| `webcodecs.fit`             | `'contain' \| 'cover' \| 'fill'`                                             | `'contain'`         | 画面适配                                                    |
| `webcodecs.audioBuffer`     | `number`                                                                     | `0.15`              | 音频抖动缓冲（秒）                                          |
| `softDecode.enabled`        | `boolean`                                                                    | `true`              | 是否启用 WASM 软解回退                                      |
| `softDecode.loaders`        | `{ avc?, openh264?, hevc? }`                                                 | 内置动态导入        | 自定义 WASM 模块加载器                                      |
| `softDecode.worker`         | `string \| (() => Worker)`                                                   | —                   | 在 Worker 中解码（推荐，避免主线程卡顿）                    |
| `softDecode.modules`        | `{ avc?, openh264?, hevc? }`                                                 | —                   | Worker 内 WASM 模块 URL                                     |
| `softDecode.maxDecodeAhead` | `number`                                                                     | `4`                 | 软解预解码帧数上限                                          |
| `softDecode.dropLateFrames` | `boolean`                                                                    | `true`              | 落后时丢弃过期帧                                            |

### Worker 软解（推荐）

软解默认在主线程；1080p 建议放到 Worker：

```js
// soft-worker.js
import { installSoftWorker } from 'fluxkit-player';
installSoftWorker(self);
```

```ts
const player = new FluxKit('#stage', {
  decoder: 'software',
  softDecode: {
    worker: '/soft-worker.js', // 或 () => new Worker(...)
    modules: {
      hevc: '/vendor/libde265/libde265.mjs',
      avc: '/vendor/h264bsd/h264bsd.mjs',
      openh264: '/vendor/openh264/openh264_kmp_glue.js',
    },
  },
});
```

Worker 内完成解码 + YUV→RGBA，主线程只接收 `ImageBitmap` 并用 2D canvas 绘制；
截图/录制仍然可用。`stats.decodeWorker` 可确认是否生效。

### 内置控制条

```ts
new FluxKit('#stage', {
  controls: true,
  // 或细粒度关闭：
  // controls: { screenshot: false, record: false, autoHide: 3000 },
});
```

控制条覆盖在画面上，包含：播放/暂停、停止、进度条、音量/静音、截图、录制、全屏、
画中画、倍速（MSE/原生路径）；直播流显示 **LIVE**（点击回到最新）并禁用进度拖动。
播放中约 2.5s 自动隐藏，移动鼠标/触摸重新出现；加载时显示 spinner，出错显示 toast。
停止后再次点击播放会重新加载上一个地址。
键盘：`Space` / `K` 播放暂停，`←` / `→` 后退/前进 5s，`M` 静音，`F` 全屏。

截图和录制也可以直接用 API：

```ts
const image = await player.snapshot(); // Blob (image/png)
player.startRecording(); // WebM
const video = await player.stopRecording(); // Blob | null
```

软解加载器示例（推荐显式传入，打包器才能静态分析）：

```ts
const player = new FluxKit('#stage', {
  softDecode: {
    loaders: {
      hevc: () => import('@yume-chan/libde265'),
      avc: () => import('@yume-chan/h264bsd'),
      openh264: () => import('@enaium/openh264-kmp'),
    },
  },
});
```

### 方法

| 方法                                                       | 说明                                                    |
| ---------------------------------------------------------- | ------------------------------------------------------- |
| `load(url, { startTime?, autoplay?, previewFirstFrame? })` | 加载并等待首个 track / 首帧就绪                         |
| `play()` / `pause()`                                       | 播放 / 暂停（WebCodecs / 软解模式同样有效）             |
| `seek(ms)`                                                 | 缓存内直接 seek；HLS VOD 会从最近分片重启（含画布路径） |
| `stop()`                                                   | 停止当前流，播放器可复用                                |
| `destroy()`                                                | 销毁并移除自动创建的元素                                |
| `setVolume(v)` / `setMuted(b)`                             | 音量 / 静音                                             |
| `setDecoderMode(mode)`                                     | 下次 `load()` 生效                                      |
| `setNativeFallback(enabled)`                               | 下次 `load()` 生效                                      |
| `setSoftDecode(enabled)`                                   | 下次 `load()` 生效                                      |
| `seekToLive()`                                             | 直播回到最新（MSE 缓冲或重新拉流）                      |
| `setPlaybackRate(rate)`                                    | 倍速（MSE / 原生 / WebCodecs / 软解）                   |
| `setQuality(bandwidth \| 'auto')`                          | HLS 手动选码率 / 恢复自动 ABR                           |
| `selectAudioTrack(id)`                                     | 切换 HLS 独立音轨（当前时间重启 source）                |
| `selectSubtitleTrack(id \| null)`                          | 开启/关闭 HLS WebVTT 字幕                               |
| `togglePictureInPicture()`                                 | 画中画（MSE / 原生 / 画布 captureStream）               |
| `snapshot(type?, quality?)`                                | 当前画面截图，返回 `Blob`                               |
| `startRecording(options?)`                                 | 开始录制（MediaRecorder / WebM）                        |
| `stopRecording()`                                          | 停止录制并返回 `Blob`（无录制则 `null`）                |
| `toggleFullscreen()`                                       | 容器全屏 / 退出全屏                                     |
| `on(type, fn)` / `once` / `off`                            | 事件订阅                                                |

只读属性：`audioTracks`、`subtitleTracks`、`currentTime`（ms）、`duration`（ms，直播为 `Infinity`）、
`paused`、`volume`、`muted`、`isRecording`、`isStopped`、`isLoading`、
`playbackRate`、`isLive`、`currentProtocol`、`decoderMode`、`stats`、
`videoElement`、`canvasElement`、`mediaTracks`。

### 事件

```ts
player.on('ready', ({ tracks, protocol, decoder }) => {});
player.on('metadata', ({ width, height, duration, live }) => {});
player.on('stats', (stats) => {});
player.on('loaded', ({ width, height }) => {}); // 首帧
player.on('qualitychange', ({ bandwidth }) => {}); // HLS ABR / 手动切码率
player.on('audiochange', ({ id }) => {}); // 独立音轨切换
player.on('subtitlechange', ({ id }) => {}); // 字幕开关
player.on('error', (err) => {}); // FluxKitError
player.on('ended', () => {});
player.on('seeked', ({ time }) => {});
player.on('play', () => {});
player.on('pause', () => {});
player.on('log', ({ level, message }) => {});
```

错误码（`err.code`）：`ELEMENT_NOT_FOUND`、`NO_DECODER`、`MSE_UNSUPPORTED_CODEC`、
`WEBCODECS_UNSUPPORTED`、`MP4_MOOV_AT_END`、`HLS_ENCRYPTED`、
`SOFT_DECODER_MISSING`、`SOFT_DECODER_NO_CONFIG`、`SOFT_PROFILE_UNSUPPORTED`、
`SOFT_DECODE_FAILED`、`AUTOPLAY_BLOCKED`、`SEEK_UNSUPPORTED` 等。

### 统计信息

```ts
interface PlayerStats {
  bytesReceived: number;
  kbps: number;
  protocol: Protocol;
  decoder: 'mse' | 'webcodecs' | 'software' | 'native' | 'none';
  hardwareAcceleration: 'preferred' | 'software' | 'unknown';
  videoCodec?: string; // 'H.264' | 'HEVC'
  audioCodec?: string;
  width?: number;
  height?: number;
  fps: number;
  decodedVideoFrames: number;
  droppedVideoFrames: number;
  decodedAudioFrames: number;
  audioPeak: number; // 最近 1 秒峰值（0..1），用于判断音源是否静音
  audioState: string; // AudioContext: running / suspended / none
  audioVolume: number; // Web Audio 有效增益 0..1
  audioPath: 'mse' | 'webaudio' | 'none'; // MSE 内解码 / Web Audio / 无
  decodeWorker: boolean; // 软解是否运行在 Worker
  bufferAhead: number; // 秒
  latency: number; // 直播延迟（≈ bufferAhead）
  variantBandwidth: number; // 当前 HLS variant 码率（bps），无则 0
  live: boolean;
}
```

## 解码路径与软解

FluxKit 按以下顺序协商：

1. **MSE**：`MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"')`
   - Safari 17+、Edge (Windows)、Chrome 107+（平台具备 HEVC 硬解时）返回 true；
   - 走浏览器媒体管线，**硬件解码**，功耗最低，A/V 同步最稳。
2. **WebCodecs**：`VideoDecoder.isConfigSupported({ codec, description: hvcC })`
   - 在 MSE 不支持 HEVC 的环境里，`VideoDecoder` 往往仍可调用平台解码器；
   - 视频画到 `<canvas>`，音频走 Web Audio，FluxKit 自己维护播放时钟。
3. **WASM 软解**（`softDecode.enabled`）：
   - H.265：`@yume-chan/libde265`（libde265 的 WASM 构建，支持 Main profile）；
   - H.264 Baseline：`@yume-chan/h264bsd`；H.264 Main/High：`@enaium/openh264-kmp`（OpenH264）；
   - 两个模块都按需加载，约 165–300 KB；解码在 CPU 上完成，
     YUV 平面通过 WebGL 着色器转 RGB（无 WebGL 时退化为 2D 转换）。
4. **原生 `<video src>`**：仅 MP4 / HLS，且 `allowNativeFallback` 为 true。

```ts
// 强制软解（例如在无 HEVC 硬解的 Linux Chrome 上）
const player = new FluxKit('#stage', { decoder: 'software' });
```

**现实提醒**：

- Chrome 在 Linux 上通常既没有 HEVC 的 MSE 也没有 WebCodecs 解码器，软件回退会接管；
  720p 在普通笔记本上约 30fps；1080p 在本项目测试机（32 vCPU）主线程约 30fps，
  Worker 路径同样 30fps，但主线程最大停顿从约 90ms 降到 50ms；低核机器建议开启
  `softDecode.worker`（见下文「Worker 软解」）；4K 不建议。
- 软解 H.264 Baseline 使用 h264bsd，Main/High 使用 OpenH264；High 10-bit 等
  扩展 profile 仍可能不支持。
- 软解默认在主线程；1080p 直播建议用 `softDecode.worker` 放到 Worker，
  或降低分辨率 / 服务端转码；
- 直播软解落后超过 1s 会跳到下一个关键帧重同步，避免延迟无限增长（整 GOP 丢弃）。

## 已知限制

- **HLS AES-128 / AES-256-GCM** 依赖 WebCrypto 安全上下文（HTTPS 或 localhost）；
  非安全上下文会报 `HLS_DECRYPT_UNSUPPORTED`。
- **MP4** 需要 faststart（`moov` 在 `mdat` 前）；否则自动回退原生播放。
- **Dolby (ac-3 / ec-3)** 音轨不支持；HLS 会自动回退到同一主播放列表里的 AAC 音轨。
- **G.711** 固定按 8 kHz 解码；部分摄像机 FLV 头里的采样率字段不可信，所以不采用它。
- 默认 `muted: true` 是为了自动播放；demo 右下角有「取消静音」按钮，取消后
  G.711 / AAC 的 Web Audio 输出才会出声。
- **软解性能**受设备 CPU 限制；H.264 Main/High 的 OpenH264 WASM 约 367 KB。
  H.265 软解是单线程 WASM，1080p 通常只能接近 30fps，4K 不建议；海康 4200
  等桌面客户端使用系统/GPU 硬解，性能不能直接对比。优先使用支持 HEVC 的
  浏览器/系统解码器，或改用摄像机的 H.264 子码流。
- **HLS ABR** 只在 MSE 路径生效；WebCodecs / 软解 / 原生路径保留当前 variant。
- **HLS 音轨切换** 会从当前时间重启 HLS source（短暂重新缓冲），视频/字幕不重新下载；
- **seek** 的画布路径只支持 HLS VOD；MP4/FLV 点播超出缓冲范围仍会报 `SEEK_UNSUPPORTED`；
- **PiP** 的画布路径依赖 `canvas.captureStream()` 与浏览器用户手势；两者缺失时会报 `PIP_UNSUPPORTED`/`PIP_FAILED`；
- **字幕** 目前只支持 HLS WebVTT（含 `X-TIMESTAMP-MAP`），不支持 SRT/IMSC、样式自定义和字幕搜索。
- **软解不参与 A/V 漂移校正**：以音频时钟为准，音频不可用时使用系统时钟。
- 仅支持 fMP4 的 MSE 封装；不生成 MPEG-TS。

## 常见问题

**播放不了，先检查网络层，而不是解码器：**

- `HTTP 301 → HTTPS`：如果目标 HTTPS 使用自签证书，浏览器会在 `fetch` 阶段直接拦截
  （`ERR_CERT_AUTHORITY_INVALID`），CORS 都还没开始。请在浏览器里访问一次并信任证书，
  或给源站换成受信任的证书，或通过同源反向代理播放。
- 跨域：源站必须返回 `Access-Control-Allow-Origin`（或页面与流同源，或走代理）。
- 浏览器能打开 URL ≠ 能播放：`<video>` 的原生播放可以容忍一些证书/跨域差异，
  而 MSE/WebCodecs 走 `fetch`，规则更严格。
- ZLMediaKit 返回 `无效的流地址`：`.live.flv` 可用但 `.live.mp4` / `.live.ts` /
  `hls.m3u8` 返回 404，通常是服务端没有开启对应协议。在 `config.ini` 的
  `[protocol]` 中设置 `enable_fmp4=1`、`enable_ts=1`、`enable_hls=1` 后重启即可。

```bash
# 开发期同源代理示例（Vite）：/zlm/* → https://172.16.1.54/zlm/*
# vite.config.ts 里已给出 /zlm 的示例配置（secure: false）
```

## 开发

```bash
npm install
npm run dev        # 打开 demo（Vite，默认 http://localhost:5173）
npm run test               # 82 个单元测试：FLV / MP4 / HEVC / fMP4 / HLS / TS / AMF0 / G.711 / 软解 / 断点重排
npm run test:e2e           # 28 个 Chrome 场景
npm run test:e2e:firefox   # 28 个 Firefox 场景（geckodriver / WebDriver）
npm run typecheck
npm run build      # ESM + UMD + d.ts → dist/
```

端到端测试会下载公开测试流和一段 720p HEVC 片段，验证：

- HLS (TS)、HLS (fMP4 + 独立音轨)、HTTP-FLV、MP4；
- H.264 的 MSE 与 WebCodecs 两条路径；
- 在无 HEVC 平台解码器的 Chrome 上，`auto` 与 `software` 都能通过 libde265 播放；
- 真实 ZLMediaKit 摄像机的 4K H.264 + G.711 A-law（MSE 视频 + Web Audio 音频旁路）。

目录结构：

```
src/
  player.ts            播放器门面
  source/              stream / hls
  demux/               flv / mp4 / ts / hls 播放列表
  remux/               fMP4 muxer
  codec/               H.264 / H.265 / AAC 解析与配置记录
  render/              mse / webcodecs / software / audio
  soft/                libde265 / h264bsd / OpenH264 适配器
  protocol/            amf0（FLV metadata）
  pipeline/            timeline / segmenter
  io/                  http / websocket
demo/                  可交互演示页
test/                  vitest 单元测试
e2e/                   无头 Chrome 端到端脚本
```

## 质量

- **82** 个单元测试（codec / demux / remux / pipeline / soft / G.711 / ABR / 字幕）
- **28** 个真实 Chrome / Firefox E2E 场景（MSE / WebCodecs / WASM / HLS / 控制条 / 音频）
- ESLint + Prettier，覆盖率阈值（statements 40% / branches 25%）
- GitHub Actions：typecheck + lint + test + build + E2E；Release 自动发布
- 详情见 [测试报告](docs/TEST-REPORT.md)

## 发布

```bash
npm run typecheck && npm test && npm run build
npm pack --dry-run
npm publish          # 发布到官方 npm（publishConfig 已固定）
```

包名为 `fluxkit-player`（`fluxkit` 已被 npm 上另一个无关包占用）。
详见 [docs/PUBLISHING.md](docs/PUBLISHING.md)。

## 许可证

MIT © FluxKit contributors
