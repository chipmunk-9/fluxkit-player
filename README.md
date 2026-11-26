# FluxKit · 流光

> **一个播放器，所有流媒体。**
> 在浏览器里播放 HTTP-FLV、WS-FLV、MP4、HTTP-FMP4、HLS、RTSP、RTMP，H.264 / H.265 优先走硬件解码。

`FluxKit` 是一个零依赖的 TypeScript 视频播放库。它自己完成解封装（demux）、
时间线规整、fMP4 封装，再把数据交给 **MSE**（浏览器原生硬解）或
**WebCodecs**（`VideoDecoder`，同样优先硬解）渲染，解码失败时还能回退到
浏览器原生 `<video>`。

- 包名：`fluxkit` · 全局变量：`FluxKit` · 中文名：**流光 Kit**
- 浏览器直接可用，无需 wasm、无需服务端转码（RTSP/RTMP 需要一个 WebSocket 隧道）
- ESM / UMD 双格式，完整 TypeScript 类型

---

## 目录

- [为什么叫 FluxKit](#为什么叫-fluxkit)
- [特性](#特性)
- [协议支持矩阵](#协议支持矩阵)
- [安装与快速开始](#安装与快速开始)
- [架构](#架构)
- [API](#api)
  - [构造参数](#构造参数)
  - [方法](#方法)
  - [事件](#事件)
  - [统计信息](#统计信息)
- [RTSP / RTMP 网关](#rtsp--rtmp-网关)
- [解码路径与 H.265](#解码路径与-h265)
- [已知限制](#已知限制)
- [开发](#开发)
- [许可证](#许可证)

---

## 为什么叫 FluxKit

**Flux** = 流、通量；**Kit** = 套件。视频的本质是一段持续流动的数据，
这个库做的就是把「流」接住、拆开、再喂给浏览器的解码器。中文名「流光」，
取「流」与「光」（画面）之意。

```ts
import { FluxKit } from 'fluxkit';

const player = new FluxKit('#stage', { decoder: 'auto' });
await player.load('https://example.com/live/room1.flv');
```

## 特性

| | |
|---|---|
| **协议** | HTTP-FLV、WS-FLV、MP4、HTTP-FMP4、HLS（TS / fMP4）、RTSP、RTMP |
| **编码** | H.264 (AVC)、H.265 (HEVC)、AAC、MP3（FLV 容器内） |
| **硬解** | MSE 原生硬解 / WebCodecs `hardwareAcceleration: 'prefer-hardware'` |
| **低延迟** | 边下边解，fMP4 分片可低至 200–500 ms；直播自动追帧 |
| **HLS 完整性** | TS / fMP4、主播放列表、独立音轨、字节范围、直播与 VOD |
| **零依赖** | 不依赖 flv.js / hls.js / mpegts.js，全部自研 |
| **容错** | 解码失败自动降级（MSE → WebCodecs → 原生）、Content-Type 纠错、断线重连 |
| **类型** | 100% TypeScript，导出全部 demux/codec 工具函数 |

## 协议支持矩阵

| 容器 / 协议 | 传输方式 | 状态 | 备注 |
|---|---|:--:|---|
| HTTP-FLV | `fetch` 流式 | ✅ | 最常见的低延迟直播方案 |
| WS-FLV | WebSocket | ✅ | 纯二进制帧 |
| MP4 | HTTP | ✅ | faststart / moov 前置；moov 在尾部时回退原生 |
| HTTP-FMP4 | HTTP | ✅ | 流式解析 `moof` / `mdat`，首帧即播 |
| HLS (TS) | HTTP | ✅ | VOD + 直播、主播放列表、字节范围 |
| HLS (fMP4) | HTTP | ✅ | `EXT-X-MAP`、`EXT-X-MEDIA` 独立音轨、字节范围 |
| RTSP | WebSocket 隧道 | ✅ | H.264 / H.265 / AAC，TCP interleaved，Basic / Digest 认证 |
| RTMP | WebSocket 隧道 | ✅ | 握手 / chunk stream / AMF0 / play |
| HLS AES-128 加密 | — | 🚧 | 计划中 |
| MPEG-DASH | — | ❌ | 不在 v0.1 范围 |

> **为什么 RTSP/RTMP 需要隧道？** 浏览器不允许 JavaScript 打开原始 TCP
> socket，而 RTSP/RTMP 都是 TCP 协议。FluxKit 实现了完整的协议栈，但字节
> 需要经过一个 WebSocket ↔ TCP 的透明隧道。[示例网关](./examples/ws-tunnel.mjs)
> 只有 40 行。

## 安装与快速开始

```bash
npm install fluxkit
```

### ESM

```ts
import { FluxKit } from 'fluxkit';

const player = new FluxKit('#stage', {
  decoder: 'auto',        // 'auto' | 'mse' | 'webcodecs' | 'native'
  autoplay: true,
  muted: true,            // 浏览器自动播放策略要求静音
  liveBufferTarget: 1.5,  // 直播目标缓冲（秒），超过会轻微加速追帧
  segmentDuration: 500,   // MSE 分片时长（毫秒），越小延迟越低
});

player.on('stats', (s) => {
  console.log(`${s.protocol} ${s.decoder} ${s.fps}fps ${s.kbps}kbps 延迟 ${s.latency}s`);
});
player.on('error', (e) => console.error(e));

await player.load('https://example.com/live/room1.flv');
```

### `<script>` 直接引入

```html
<script src="https://unpkg.com/fluxkit/dist/fluxkit.umd.cjs"></script>
<script>
  // UMD 全局是所有导出的命名空间，播放器类在 .FluxKit 上
  const { FluxKit } = window.FluxKit;

  const player = new FluxKit('#stage', { decoder: 'auto', muted: true });
  player.load('/live/stream.flv');
</script>
```

### 播放各种源

```ts
await player.load('https://cdn.example.com/vod/movie.mp4');
await player.load('https://cdn.example.com/live/index.m3u8');
await player.load('https://cdn.example.com/live/stream.fmp4');
await player.load('wss://cdn.example.com/live/stream.flv');   // WS-FLV

player.setTransport({
  rtspGateway: 'ws://localhost:8889',
  rtmpGateway: 'ws://localhost:8890',
});

await player.load('rtsp://admin:pass@192.168.1.10/Streaming/Channels/101');
await player.load('rtmp://live.example.com/app/stream1');
```

### 原生 `<video>` / `<canvas>`

```ts
const player = new FluxKit(document.querySelector('video')!, options);
// WebCodecs 模式会自动在同级容器创建一个 canvas 覆盖层
```

传入 `div` 最省心：FluxKit 会创建 `<video>` 和 `<canvas>` 并叠放。

## 架构

```
                       ┌──────────────────────────────────────────┐
  URL ──► 协议探测 ──► │ Source                                   │
                       │  HttpStream / WsStream                   │
                       │  HlsSource / RtspSource / RtmpSource     │
                       └───────────────┬──────────────────────────┘
                                       │ bytes
                       ┌───────────────▼──────────────────────────┐
                       │ Demuxer                                  │
                       │  FLV · MP4/fMP4 · MPEG-TS · RTP          │
                       │  → Track[] + Sample[]（统一 AVCC）        │
                       └───────────────┬──────────────────────────┘
                                       │ samples
                       ┌───────────────▼──────────────────────────┐
                       │ Timeline（归零 / 单调 DTS / 33-bit wrap） │
                       └───────────────┬──────────────────────────┘
                                       │
                       ┌───────────────▼──────────────────────────┐
                       │ Segmenter（按关键帧切 500ms 分片）        │
                       └───────┬─────────────────────┬────────────┘
                               │                     │
                ┌──────────────▼───────┐   ┌─────────▼─────────────┐
                │ MSE Renderer         │   │ WebCodecs Renderer    │
                │ fMP4 → SourceBuffer  │   │ VideoDecoder → canvas │
                │ <video> 原生硬解      │   │ AudioDecoder → WebAudio│
                └──────────────────────┘   └───────────────────────┘
```

关键设计：

1. **统一样本格式**：所有 demuxer 输出 4 字节长度前缀（AVCC）的访问单元，
   音频输出裸 AAC 帧 + `AudioSpecificConfig`。上层完全协议无关。
2. **自研 fMP4 muxer**：`ftyp + moov (mvex)` 初始化段与 `moof + mdat` 媒体段，
   每个 SourceBuffer 单轨初始化，规避 MSE 的跨轨约束。
3. **时间线归一化**：任何流的任意起始 PTS 都会归零；DTS 强制单调递增，
   MSE 不会因为非单调时间戳卡死。
4. **解码器协商**：先问 `MediaSource.isTypeSupported()`，再问
   `VideoDecoder.isConfigSupported()`，最后才回退 `<video src>`。

更多细节见 [docs/architecture.md](docs/architecture.md)。

## API

### 构造参数

```ts
new FluxKit(target, options?)
```

`target`：CSS 选择器、容器 `HTMLElement`、`HTMLVideoElement` 或 `HTMLCanvasElement`。

| 选项 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `decoder` | `'auto' \| 'mse' \| 'webcodecs' \| 'native'` | `'auto'` | 解码路径 |
| `protocol` | `Protocol \| 'auto'` | `'auto'` | 强制协议，默认按 URL / Content-Type 探测 |
| `autoplay` | `boolean` | `true` | 首帧后自动播放 |
| `muted` | `boolean` | `true` | 静音（自动播放策略） |
| `loop` | `boolean` | `false` | 循环 |
| `volume` | `number` | `1` | 音量 0–1 |
| `logLevel` | `'silent' \| 'error' \| 'warn' \| 'info' \| 'debug'` | `'warn'` | 日志级别 |
| `logger` | `(level, msg, ...args) => void` | — | 自定义日志输出 |
| `allowNativeFallback` | `boolean` | `true` | 解码失败时回退原生播放 |
| `hardwareAcceleration` | `'prefer-hardware' \| 'prefer-software' \| 'no-preference'` | `'prefer-hardware'` | WebCodecs 偏好 |
| `segmentDuration` | `number` | `500` | MSE 分片目标时长（ms） |
| `liveBufferTarget` | `number` | `1.5` | 直播目标缓冲（秒） |
| `catchUp` | `boolean` | `true` | 落后时自动 1.06× 追帧 |
| `retry` | `{ maxRetries, delay, maxDelay }` | `3 / 1000 / 8000` | HTTP 连接重试 |
| `timeout` | `number` | `10000` | 连接 / 握手超时（ms） |
| `headers` | `Record<string,string>` | `{}` | HTTP 请求头 |
| `transport.rtspGateway` | `string` | — | RTSP 的 WS 隧道地址 |
| `transport.rtmpGateway` | `string` | — | RTMP 的 WS 隧道地址 |
| `hls.mode` | `'demux' \| 'native'` | `'demux'` | HLS 走自研管线或原生 |
| `hls.maxBandwidth` | `number` | — | 主播放列表码率上限 |
| `webcodecs.fit` | `'contain' \| 'cover' \| 'fill'` | `'contain'` | 画面适配 |
| `webcodecs.audioBuffer` | `number` | `0.15` | 音频抖动缓冲（秒） |

### 方法

| 方法 | 说明 |
|---|---|
| `load(url, { startTime?, autoplay? })` | 加载并等待首个 track / 首帧就绪 |
| `play()` / `pause()` | 播放 / 暂停（WebCodecs 模式同样有效） |
| `seek(ms)` | 跳转。缓存内直接 seek；HLS VOD 会从最近分片重启 |
| `stop()` | 停止当前流，播放器可复用 |
| `destroy()` | 销毁并移除自动创建的元素 |
| `setVolume(v)` / `setMuted(b)` | 音量 / 静音 |
| `setDecoderMode(mode)` | 下次 `load()` 生效 |
| `setNativeFallback(enabled)` | 下次 `load()` 生效 |
| `setTransport({ rtspGateway, rtmpGateway })` | 下次 `load()` 生效 |
| `on(type, fn)` / `once` / `off` | 事件订阅 |

只读属性：`currentTime`（ms）、`duration`（ms，直播为 `Infinity`）、
`paused`、`volume`、`isLive`、`currentProtocol`、`decoderMode`、`stats`、
`videoElement`、`canvasElement`、`mediaTracks`。

### 事件

```ts
player.on('ready', ({ tracks, protocol, decoder }) => {});
player.on('metadata', ({ width, height, duration, live }) => {});
player.on('stats', (stats) => {});
player.on('loaded', ({ width, height }) => {});   // 首帧
player.on('error', (err) => {});                  // FluxKitError
player.on('ended', () => {});
player.on('seeked', ({ time }) => {});
player.on('play', () => {});
player.on('pause', () => {});
player.on('log', ({ level, message }) => {});
```

错误码（`err.code`）：`ELEMENT_NOT_FOUND`、`NO_DECODER`、`MSE_UNSUPPORTED_CODEC`、
`WEBCODECS_UNSUPPORTED`、`MP4_MOOV_AT_END`、`HLS_ENCRYPTED`、
`RTSP_GATEWAY_REQUIRED`、`RTMP_GATEWAY_REQUIRED`、`AUTOPLAY_BLOCKED`、
`SEEK_UNSUPPORTED` 等。

### 统计信息

```ts
interface PlayerStats {
  bytesReceived: number;
  kbps: number;
  protocol: Protocol;
  decoder: 'mse' | 'webcodecs' | 'native' | 'none';
  hardwareAcceleration: 'preferred' | 'software' | 'unknown';
  videoCodec?: string;       // 'H.264' | 'HEVC'
  audioCodec?: string;
  width?: number; height?: number;
  fps: number;
  decodedVideoFrames: number;
  droppedVideoFrames: number;
  bufferAhead: number;       // 秒
  latency: number;           // 直播延迟（≈ bufferAhead）
  live: boolean;
}
```

## RTSP / RTMP 网关

浏览器里播放 RTSP/RTMP 的唯一方式是让服务端把 TCP 字节透明转发到
WebSocket。仓库自带一个 40 行的示例：

```bash
npm i ws
node examples/ws-tunnel.mjs 8889 554     # RTSP  → ws://localhost:8889
node examples/ws-tunnel.mjs 8890 1935    # RTMP  → ws://localhost:8890
```

```ts
const player = new FluxKit('#stage', {
  transport: {
    rtspGateway: 'ws://localhost:8889',
    rtmpGateway: 'ws://localhost:8890',
  },
});
await player.load('rtsp://admin:pass@192.168.1.10/Streaming/Channels/101');
```

> 生产环境请把隧道放在 TLS + 鉴权之后；它会转发任意 TCP 流量。

如果不想暴露 RTSP/RTMP，另一种更省事的生产方案是让服务端转成 HTTP-FLV /
HLS（例如 `ffmpeg -rtsp_transport tcp -i rtsp://… -c copy -f flv rtmp://…`），
FluxKit 直接播放转封装后的地址即可。

## 解码路径与 H.265

FluxKit 按以下顺序协商：

1. **MSE**：`MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"')`
   - Safari 17+、Edge (Windows)、Chrome 107+（平台具备 HEVC 硬解时）返回 true；
   - 走浏览器媒体管线，**硬件解码**，功耗最低，A/V 同步最稳。
2. **WebCodecs**：`VideoDecoder.isConfigSupported({ codec, description: hvcC })`
   - 在 MSE 不支持 HEVC 的环境里，`VideoDecoder` 往往仍可调用平台解码器；
   - 视频画到 `<canvas>`，音频走 Web Audio，FluxKit 自己维护播放时钟。
3. **原生 `<video src>`**：仅 MP4 / HLS，且 `allowNativeFallback` 为 true。

```ts
// 强制走 WebCodecs（例如想拿到解码帧做 AI 分析）
const player = new FluxKit('#stage', { decoder: 'webcodecs' });
```

**现实提醒**：Chrome 在 Linux 上通常既没有 HEVC 的 MSE 也没有 WebCodecs 解码器；
纯软件解码不在 v0.1 范围内。这类环境请让服务端转码为 H.264，或等待 wasm 解码后端。

## 已知限制

- **HLS AES-128 加密**尚未实现（会抛 `HLS_ENCRYPTED`）。
- **RTSP/RTMP** 必须经过 WebSocket 隧道。
- **MP4** 需要 faststart（`moov` 在 `mdat` 前）；否则自动回退原生播放。
- **HLS 不连续序列**（`EXT-X-DISCONTINUITY`，如插播广告）时间戳会跳变，
  目前只 flush 不重排，可能造成一次卡顿。
- **Dolby (ac-3 / ec-3)** 音轨不支持；HLS 会自动回退到同一主播放列表里的 AAC 音轨。
- **WebCodecs 路径**不做 RTCP/NTP 级 A/V 同步，长时间播放可能有毫秒级漂移；
  直播建议优先 MSE。
- **H.265 软解**不在范围内。
- 仅支持 fMP4 的 MSE 封装；不生成 MPEG-TS。

## 开发

```bash
npm install
npm run dev        # 打开 demo（Vite，默认 http://localhost:5173）
npm run test       # 22 个单元测试：FLV / MP4 / HEVC / fMP4 / HLS / AMF0 / RTSP / RTP
npm run test:e2e   # 真实 Chrome 端到端：FLV / MP4 / HLS(TS+fMP4) × MSE / WebCodecs
npm run typecheck
npm run build      # ESM + UMD + d.ts → dist/
```

目录结构：

```
src/
  player.ts            播放器门面
  source/              协议源（stream / hls / rtsp / rtmp）
  demux/               flv / mp4 / ts / hls 播放列表
  remux/               fMP4 muxer
  codec/               H.264 / H.265 / AAC 解析与配置记录
  render/              mse / webcodecs
  protocol/            rtmp / rtsp / rtp / sdp / amf0
  pipeline/            timeline / segmenter
  io/                  http / websocket
demo/                  可交互演示页
examples/ws-tunnel.mjs RTSP/RTMP 的 WS 隧道
test/                  vitest 单元测试
e2e/                   无头 Chrome 端到端脚本
```

## 许可证

MIT © FluxKit contributors
