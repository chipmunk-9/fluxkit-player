# FluxKit 使用指南

面向业务接入的实操文档。完整 API 见 [README](../README.md)，架构见
[architecture.md](./architecture.md)。

---

## 1. 安装

```bash
npm install fluxkit-player
```

需要 **WASM 软解**（H.265 在无平台解码器的浏览器上）时再装：

```bash
npm install @yume-chan/libde265 @yume-chan/h264bsd @enaium/openh264-kmp
```

> 软解是可选依赖；不装也能正常播 H.264（MSE/WebCodecs）。

---

## 2. 最小示例

```ts
import { FluxKit } from 'fluxkit-player';

const player = new FluxKit('#stage', {
  decoder: 'auto',   // 自动协商
  autoplay: true,
  muted: true,       // 浏览器自动播放要求静音
});

player.on('error', (err) => console.error(err));
await player.load('https://example.com/live/room1.flv');
```

HTML 只需要一个**有尺寸**的容器：

```html
<div id="stage" style="width: 960px; aspect-ratio: 16/9; background: #000"></div>
```

`FluxKit` 会自动在容器里创建 `<video>`（MSE）和 `<canvas>`（WebCodecs/软解）。

---

## 3. 播放不同协议

```ts
// HTTP-FLV（低延迟直播）
await player.load('https://cdn.example.com/live/room1.flv');

// WS-FLV
await player.load('wss://cdn.example.com/live/room1.flv');

// HLS（自动识别 .m3u8）
await player.load('https://cdn.example.com/vod/index.m3u8');

// MP4（建议 faststart：moov 在 mdat 前）
await player.load('https://cdn.example.com/vod/movie.mp4');

// HTTP-FMP4（持续输出的 fMP4 流）
await player.load('https://cdn.example.com/live/stream.live.mp4');
```

协议默认按 URL 后缀 + `Content-Type` 自动判断；也可以在构造时强制：

```ts
new FluxKit('#stage', { protocol: 'hls' });
```

---

## 4. 容器与画面

| 传入 | 行为 |
|---|---|
| `div`（推荐） | 自动创建 video + canvas，填满容器 |
| `<video>` | 直接用这个 video，canvas 覆盖在其上 |
| `<canvas>` | 直接用这个 canvas，video 作为音频/回退载体 |

画面适配：

```ts
new FluxKit('#stage', {
  webcodecs: { fit: 'contain' }, // 'contain' | 'cover' | 'fill'
});
```

容器必须有宽高；建议 `aspect-ratio: 16/9`。

---

## 5. 解码路径

`decoder: 'auto'` 的协商顺序：

```
MSE → WebCodecs → WASM 软解 → 原生 <video>
```

| 值 | 用途 |
|---|---|
| `'auto'` | 默认，推荐 |
| `'mse'` | 只用 MSE（排查/强制硬解） |
| `'webcodecs'` | 只用 WebCodecs |
| `'software'` | 只用 WASM 软解 |
| `'native'` | 直接 `<video src>`（仅 MP4/HLS） |

当前实际使用的路径会通过 `ready` 事件和 `stats` 暴露：

```ts
player.on('ready', ({ decoder, protocol, tracks }) => {
  console.log(protocol, decoder, tracks);
});
// decoder: 'mse' | 'webcodecs' | 'software' | 'native'
```

---

## 6. H.265 与软解

H.265 能不能硬解，取决于**浏览器 + 操作系统 + 硬件**，不是 npm 包能装的：

- macOS / iOS：系统自带；
- Windows：需要安装 **HEVC Video Extensions** + 支持 HEVC 的显卡；
- Android / ChromeOS：设备支持即可；
- Linux 桌面 Chrome/Chromium：通常不支持（本库会自动落到软解）。

装软解并显式提供加载器（推荐，打包器才能静态分析）：

```ts
const player = new FluxKit('#stage', {
  softDecode: {
    enabled: true,
    loaders: {
      hevc: () => import('@yume-chan/libde265'),
      avc: () => import('@yume-chan/h264bsd'),
    },
  },
});
```

Vite 用户如果遇到依赖优化问题，在 `vite.config.ts` 加：

```ts
optimizeDeps: {
  exclude: ['@yume-chan/libde265', '@yume-chan/h264bsd'],
}
```

软解性能参考：720p 约 30fps；1080p 在本项目测试机（32 vCPU）主线程和 Worker
均为 30fps，但 Worker 的主线程最大停顿从约 90ms 降到 50ms；低核机器建议用 Worker。
4K 不建议软解。直播软解落后超过 1s 会跳到下一个关键帧重同步，避免延迟无限增长。

### 软解 Worker（推荐）

把解码和 YUV→RGBA 放到 Worker，主线程只负责合成，1080p 会明显更稳：

```js
// soft-worker.js
import { installSoftWorker } from 'fluxkit-player';
installSoftWorker(self);
```

```ts
const player = new FluxKit('#stage', {
  decoder: 'software',
  softDecode: {
    worker: '/soft-worker.js', // 或 () => new Worker('/soft-worker.js', { type: 'module' })
    modules: {
      hevc: 'https://cdn.jsdelivr.net/npm/@yume-chan/libde265@1.0.0/libde265.mjs',
      avc: 'https://cdn.jsdelivr.net/npm/@yume-chan/h264bsd@1.1.1/h264bsd.mjs',
    },
  },
});
```

- Worker 使用 `OffscreenCanvas.transferToImageBitmap()` 输出帧；
- 主线程 2D canvas 绘制，截图/录制继续可用；
- `stats.decodeWorker === true` 表示已生效；
- Worker 初始化失败会自动回退主线程。
H.264 Baseline 用 h264bsd，Main/High 用 OpenH264；更冷门的扩展 profile 可能回退原生或报
`SOFT_PROFILE_UNSUPPORTED`。

---

## 7. React

```tsx
import { useEffect, useRef } from 'react';
import { FluxKit, type FluxKitOptions } from 'fluxkit-player';

export function FluxPlayer({
  src,
  options,
}: {
  src: string;
  options?: FluxKitOptions;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const player = useRef<FluxKit | null>(null);

  useEffect(() => {
    if (!stage.current) return;
    const instance = new FluxKit(stage.current, {
      autoplay: true,
      muted: true,
      ...options,
    });
    player.current = instance;
    void instance.load(src).catch(console.error);
    return () => {
      instance.destroy();
      player.current = null;
    };
  }, [src]);

  return <div ref={stage} style={{ width: '100%', aspectRatio: '16 / 9' }} />;
}
```

完整示例见 [`examples/react/FluxPlayer.tsx`](../examples/react/FluxPlayer.tsx)。

## 8. Vue 3

```vue
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { FluxKit, type FluxKitOptions } from 'fluxkit-player';

const props = defineProps<{ src: string; options?: FluxKitOptions }>();
const el = ref<HTMLDivElement>();
let player: FluxKit | null = null;

onMounted(async () => {
  player = new FluxKit(el.value!, { autoplay: true, muted: true, ...props.options });
  await player.load(props.src);
});

onBeforeUnmount(() => player?.destroy());
</script>

<template>
  <div ref="el" class="flux-player" />
</template>

<style scoped>
.flux-player { width: 100%; aspect-ratio: 16 / 9; }
</style>
```

完整示例见 [`examples/vue/FluxPlayer.vue`](../examples/vue/FluxPlayer.vue)。

---

## 9. 直接 `<script>` 引入（UMD）

```html
<script src="https://unpkg.com/fluxkit-player/dist/fluxkit.umd.cjs"></script>
<script>
  // 全局是命名空间，类在 .FluxKit 上
  const { FluxKit } = window.FluxKit;

  const player = new FluxKit('#stage', { autoplay: true, muted: true });
  player.load('/live/stream.flv');
</script>
```

可直接打开的完整页面：[`examples/minimal.html`](../examples/minimal.html)。

---

## 10. 播放控制与事件

### 内置控制条

```ts
const player = new FluxKit('#stage', { controls: true });
```

画面内会出现控制条：

- 播放 / 暂停、停止；**停止后再次播放会重新加载上一个地址**
- 进度条（VOD 可拖动；直播显示 **LIVE**，点击回到最新）
- 音量 / 静音
- **截图**（下载 PNG）
- **录制**（下载 WebM，按钮上显示 REC 计时）
- 全屏、画中画、倍速（MSE / 原生路径）
- 加载中 spinner、错误 toast

细粒度配置：

```ts
new FluxKit('#stage', {
  controls: {
    autoHide: 3000,      // 自动隐藏毫秒
    screenshot: true,
    record: true,
    fullscreen: true,
    downloadName: 'my-player',
  },
});
```

快捷键（容器获得焦点时）：`Space`/`K` 播放暂停，`←`/`→` ±5s，`M` 静音，`F` 全屏。

> 录制使用 `MediaRecorder`，输出 WebM。音频在 **增益之后** 采集：
> 静音状态下录到的音频是静音；需要声音请先取消静音。
> MSE 内解码的 AAC 由 `<video>.captureStream()` 采集；
> G.711 等 Web Audio 旁路音频会单独合并进录制流。

也可以不用内置 UI，直接调：

```ts
const image = await player.snapshot();          // Blob
player.startRecording();
const video = await player.stopRecording();    // Blob | null
await player.toggleFullscreen();
await player.togglePictureInPicture();
await player.seekToLive();                      // 直播回到最新
player.setPlaybackRate(1.5);                    // MSE / native
```

### 本地 HTTP 摄像机 / 跨域

GitHub Pages demo 走 HTTPS，不能直接请求 `http://192.168.x.x/live.flv`；
摄像机一般也没有 CORS 头。启动本机代理：

```bash
npm run proxy
# http://127.0.0.1:8787/?url=<encoded-url>
```

demo 里勾选「本地代理」后直接填：

```text
http://192.168.1.64/live.flv
```

代理会补 CORS、转发 Range，并重写 HLS 播放列表中的相对分片地址。
只监听 `127.0.0.1`；端口可用 `FLUXKIT_PROXY_PORT` 修改。

### 首帧预览（不播放）

只需要显示第一帧、点播放后才真正开始播放时：

```ts
const player = new FluxKit('#stage', {
  previewFirstFrame: true,
  muted: true,
});

await player.load(url);
console.log(player.paused); // true
// 用户点击后：
await player.play();
```

也可以只对某一次加载生效：

```ts
await player.load(url, { previewFirstFrame: true });
```

预览模式会静音并短暂解码首帧，然后立即暂停；不会自动播放，也不会发出 `play` 事件。

### 自定义控制

下面的事件/方法与内置控制条使用的是同一套 API。

```ts
await player.load(url, { startTime: 0 }); // startTime: 毫秒
await player.load(url, { previewFirstFrame: true }); // 只显示首帧
await player.play();
player.pause();
await player.seek(30_000);                // 毫秒
player.setVolume(0.8);
player.setMuted(false);
player.stop();                            // 停止，可复用
player.destroy();                         // 销毁并移除自动创建的元素
```

| 事件 | 说明 |
|---|---|
| `ready` | 轨道已发现、渲染器就绪 |
| `loaded` | 首帧渲染 |
| `metadata` | 宽高、时长、是否直播 |
| `stats` | 每秒一次：fps、码率、缓冲、延迟 |
| `error` | `FluxKitError`（带 `code`） |
| `ended` / `seeked` / `play` / `pause` | 播放状态 |
| `log` | 内部日志 |

```ts
player.on('stats', (s) => {
  console.log(s.protocol, s.decoder, s.fps, s.kbps, s.bufferAhead, s.latency);
});
```

---

### 直播断线重连

默认开启（`autoReconnect: true`）：

- HTTP-FLV / WS-FLV / HLS 直播中途断开后，按 `retry` 参数指数退避重连；
- 事件：`reconnecting({ attempt, max, delay })`、`reconnected()`；
- 内置控制条会提示「连接中断，正在重连 (1/3)…」；
- 重连成功后稳定 5s 会重置尝试次数；超过次数抛 `RECONNECT_FAILED`；
- `stop()` / `destroy()` / 手动加载新地址会取消重连。

直播/点播判断：

- HTTP 响应带有限 `Content-Length` → 视为点播（FLV 文件不会循环重连）；
- HLS 有 `ENDLIST` → 点播；
- 也可以强制：

```ts
new FluxKit('#stage', { live: false }); // 例如 WS 传输的 FLV 文件
new FluxKit('#stage', { autoReconnect: false });
```

## 11. 音频

- 默认 `muted: true`，满足浏览器自动播放；
- 用户点击后再 `player.setMuted(false)`；
- AAC：MSE 或 WebCodecs `AudioDecoder`；
- G.711（IP 摄像机常见）：MSE 不支持时自动走 **Web Audio 旁路**，
  并按 `video.currentTime` 对齐；
- `setVolume()` / `setMuted()` 同时作用于 `<video>` 和 Web Audio。

```ts
button.onclick = async () => {
  player.setMuted(false);
  await player.play();
};
```

### 没声音时先看 `stats`（重要）

```ts
player.on('stats', (s) => {
  console.log({
    codec: s.audioCodec,      // 'AAC' / 'G.711 A-law'
    frames: s.decodedAudioFrames,
    peak: s.audioPeak,        // 最近 1 秒最大幅度 0..1
    state: s.audioState,      // 'running' / 'suspended' / 'none'
    gain: s.audioVolume,      // 0..1
    path: s.audioPath,        // 'mse' / 'webaudio' / 'none'
  });
});
```

判断顺序：

| 现象 | 结论 |
|---|---|
| `audioPeak < 0.01` | **音源本身是静音**（摄像机麦克风没开/无输入），播放器没问题 |
| `audioState === 'suspended'` | 浏览器还没允许音频，需要在**用户点击回调**里 `setMuted(false)` / `play()` |
| `audioVolume === 0` | 被静音了（`muted: true` 或音量为 0） |
| `audioPath === 'mse'` | AAC 由 MSE 解码，`audioFrames` / `audioPeak` 为 0 是正常的 |

> `audioPeak` 只统计 **Web Audio 解码**的音频（G.711，以及 WebCodecs/软解路径的 AAC）；
> MSE 内解码的 AAC 无法取到 PCM 峰值。

FluxKit 的测试里有 1 kHz G.711 测试音场景（`g711-tone`），
峰值约 **49%**，证明解码和调度链路正常。

demo 右侧有一个 **「测试音」** 按钮：它用独立的 `AudioContext` 播 0.8 秒 1 kHz 正弦波。
- 能听到 → 系统/浏览器声音正常，问题在音源；
- 听不到 → 先检查系统音量、浏览器标签页是否静音、输出设备。

---

## 12. 常见问题

### 播放不了，但浏览器能直接打开 URL

MSE/WebCodecs 走 `fetch`，比 `<video>` 严格：

1. **CORS**：源站必须返回 `Access-Control-Allow-Origin`；
2. **自签 HTTPS**：浏览器会在 TLS 阶段拦截，需要受信任证书；
3. **HTTP 301 到 HTTPS**：`fetch` 会跟随，但证书不受信同样失败。

排查：

```js
await fetch(url).then(r => r.status).catch(e => console.error(e));
MediaSource.isTypeSupported('video/mp4; codecs="avc1.640028"');
```

### 服务端返回 404 / 无效的流地址

库会把服务端 JSON 的 `message` 透传到错误里，例如：

```
HTTP 404: 无效的流地址
```

ZLMediaKit 常见原因：只开了 HTTP-FLV，`.live.mp4` / `.live.m3u8` 需要
`config.ini` 的 `[protocol]` 开启 `enable_fmp4` / `enable_hls`。

### MP4 不能播

需要 faststart（`moov` 在 `mdat` 前），否则 MSE 无法边下边播；
库会自动回退原生 `<video>`。

### HLS 加密

AES-128 CBC 与 AES-256-GCM 加密已支持：

- 密钥 URI 会缓存，密钥轮换时按新 URI 重新获取；
- `IV` 缺省时使用 media sequence number 推导（RFC 8216 §5.2）；
- LL-HLS 的每个 PART 按独立 CBC 流解密，使用父分片的 IV；
- 依赖 WebCrypto，非 HTTPS/localhost 页面会报 `HLS_DECRYPT_UNSUPPORTED`；
- AES-256-GCM 按 `IV(16) || ciphertext || tag(16)` 解析；
- `SAMPLE-AES` 暂不支持，会报 `HLS_ENCRYPTED`。

---

## 13. 生产建议

- 给媒体源配 **有效 TLS 证书**，并设置正确的 CORS；
- 低延迟直播优先 **HTTP-FLV / WS-FLV**，HLS 作为兼容兜底；
- HLS 分片和播放列表失败会自动重试（3 次），直播 MSE 会裁剪 30s 之前的缓冲；
- WebCodecs / 软解等画布路径也支持 `seek()`（HLS VOD）、`setPlaybackRate()` 和
  画中画；画布 PiP 通过 `canvas.captureStream()` + 隐藏 `<video>` 实现；
- HLS 支持独立音轨和 WebVTT 字幕：

  ```ts
  player.audioTracks;            // [{ id, label, language, active }]
  await player.selectAudioTrack('audio-1');
  player.subtitleTracks;         // [{ id, label, language, uri }]
  player.selectSubtitleTrack('subtitle-0');
  player.selectSubtitleTrack(null); // 关闭字幕
  ```

  音轨切换会从当前时间重启 HLS source（短暂重新缓冲）；字幕由独立加载器按
  `X-TIMESTAMP-MAP` 对齐，不依赖 MSE 生命周期。

- HLS 多码率主播放列表默认开启 ABR：缓冲低且吞吐不足时降码率，缓冲充足且吞吐
  足够时升码率；可用 `player.setQuality(400_000)` 手动选择，`setQuality('auto')`
  恢复自动；切换在分片边界完成，不会重新加载播放器；
- HLS 的 `EXT-X-DISCONTINUITY` / `EXT-X-DISCONTINUITY-SEQUENCE` 会重排时间线，
  中途变化的 `EXT-X-MAP` 会重新加载，插播/广告切换不会造成时间戳回绕；
- LL-HLS 支持 `EXT-X-PART` 与 blocking playlist reload（`_HLS_msn` / `_HLS_part`），
  可在完整分片出现前用 PART 起播；`EXT-X-PRELOAD-HINT` 暂未使用；
- H.265 终端兼容性不可控时，服务端转 H.264：
  ```bash
  ffmpeg -rtsp_transport tcp -i rtsp://cam/stream \
    -c:v libx264 -preset veryfast -tune zerolatency \
    -c:a aac -f flv rtmp://server/live/stream
  ```
- 播放页与媒体同域（nginx 反代）可以完全绕开 CORS；
- 直播延迟调优：`segmentDuration: 300~500`、`liveBufferTarget: 1~2`。
