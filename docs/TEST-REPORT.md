# FluxKit 全量测试报告

- **日期**：2026-11-30
- **被测代码**：`v0.1.11`（stop 未处理拒绝修复、HLS 故障恢复、Worker WebGL YUV）
- **结论**：**通过**。静态检查、构建、79 个单元测试、Chrome 与 Firefox 各 28 个真实浏览器端到端场景全部通过；
  音频链路用 1 kHz G.711 测试音验证（峰值 49.2%），4K 摄像机、静音、错误透传专项通过。
- **原始日志**：[`test-logs/`](./test-logs/)（unit / e2e / build / typecheck / environment）

---

## 1. 摘要

| 检查项 | 结果 | 说明 |
|---|:--:|---|
| 静态类型检查 | ✅ | `tsc --noEmit`，strict + noUnusedLocals，0 error |
| 库构建 | ✅ | ESM 225.70 kB（gzip 59.01 kB）/ UMD 183.12 kB（gzip 53.31 kB）+ `.d.ts` |
| 单元测试 | ✅ **79 / 79** | 17 个文件；逻辑模块行覆盖率 52.9% |
| 端到端测试 | ✅ **28 / 28 × 2** | Chrome 154 71 s；Firefox 158 59 s |
| 代码规范 | ✅ | ESLint + Prettier，`npm run lint` 0 error |
| CI / 发布 | ✅ | GitHub Actions：typecheck/lint/test/build + E2E + Release 发布 |
| 音频链路 | ✅ | 1 kHz G.711 测试音，峰值 49.2%，Web Audio 调度正常 |
| 内置控制条 | ✅ | 截图 772 KB、1.2s 录制 257 KB、倍速 1.5x；软解 WebGL 截图 476 KB |
| 软解 Worker | ✅ | 720p 34fps；1080p 30.7fps；ESM / UMD 均通过 |
| 1080p 软解基准 | ✅ | Chrome 主线程 29.9fps / 85ms，Worker 30.7fps / 52ms |
| 2K HEVC 软解 | ✅ | 2576×1150 24fps 源，Worker + WebGL YUV 约 24–25fps |
| HLS ABR | ✅ | `setQuality(400k→2000k)` 实时切换，`qualitychange` 正确 |
| 音轨 / 字幕 | ✅ | 2 条音轨切换 + WebVTT 字幕显示「Hello from FluxKit」 |
| 画布 seek / 倍速 / PiP | ✅ | `canvas-seek` 到 6.3s；`software-rate` 实测 2.0× |
| HLS AES-256-GCM | ✅ | 本地 GCM 两段，4× 越过第二段，密钥请求 1 次 |
| H.264 Main/High 软解 | ✅ | OpenH264 960×540 65fps，主线程 + Worker |
| 审查修复 | ✅ | HLS 直播内存裁剪、source generation、fallback/PiP/ABR/MP3/字幕健壮性 |
| Firefox 矩阵 | ✅ | 28/28；MSE / WebCodecs / 软解 / Worker / AES / LL-HLS / ABR / 字幕全通过 |
| HLS 不连续 | ✅ | 本地 fMP4：时间戳回绕 + 新 `EXT-X-MAP`，播放越过 13s |
| LL-HLS | ✅ | 本地 4 个 PART + blocking reload，完整分片请求 0 次 |
| HLS AES-128 | ✅ | 本地两段加密：隐式 IV + 显式 IV，密钥只请求 1 次 |
| HLS AES-256-GCM | ✅ | 本地两段 GCM：`IV || ciphertext || tag`，密钥只请求 1 次 |
| 直播软解重同步 | ✅ 单元 | 落后 >1s 时跳到下一个关键帧，丢弃过期帧 |
| 直播断线重连 | ✅ | 本地 flaky FLV：断连 1 次，指数退避后恢复 |
| 4K 摄像机 + G.711 | ✅ | 3840×2160 MSE 25fps；音源本身静音（峰值 0.7%） |
| 错误路径 | ✅ | 4xx 不重试，透传服务端 JSON 原因 |
| 已知缺口 | ⚠️ | 见第 8 节（Safari/WebKit、移动端、4K 等） |

---

## 2. 测试环境

| 项目 | 值 |
|---|---|
| OS | Ubuntu 24.04.5 LTS，Linux 7.0.0-34-generic x86_64 |
| CPU | 32 vCPU |
| Node / npm | v24.22.1 / 11.19.1 |
| TypeScript | 5.9.3 |
| Vite / Vitest | 8.3.8 / 5.1.2 |
| E2E 浏览器 | HeadlessChrome 154.0.8037.57 |
| Demo 浏览器 | 内嵌 Chromium 152.0.7977.167 |
| 网络 | 公网可用（HLS / FLV / MP4 公开测试流） |

浏览器能力（实测，`test-logs/environment.json`）：

| 能力 | Chrome 154（E2E） | Chromium 152（Demo） |
|---|:--:|:--:|
| MSE · H.264 | ✅ | ✅ |
| MSE · H.265 | ❌ | ✅* |
| WebCodecs · H.264 | ✅ | ✅ |
| WebCodecs · H.265 | ❌ | ✅* |
| WebCodecs · AAC | ✅ | ✅ |
| WebCodecs · G.711 alaw/ulaw | ✅ | ✅ |
| WebGL | ✅ | ✅ |

> \* 内嵌浏览器报告支持 HEVC；无头 Chrome 154 在这台 Linux 上不支持，
> 所以 `hevc-auto` 场景真实走到 WASM 软解，正好验证了自动降级。
> `isTypeSupported` 返回 true 不代表一定能解码，生产上仍以实际播放为准。

---

## 3. 静态检查与构建

| 命令 | 结果 | 日志 |
|---|:--:|---|
| `npx tsc -p tsconfig.json --noEmit` | ✅ exit 0 | `typecheck.txt` |
| `npm run build`（vite + tsc declarations） | ✅ exit 0 | `build.txt` |
| ESM 导出 | ✅ 62 个，`FluxKit` / `SoftwareRenderer` 存在 | — |
| UMD 导出 | ✅ 62 个，`window.FluxKit.FluxKit` 可用 | — |
| 已移除协议 | ✅ 无 `RtspClient` / `RtmpClient` 导出，`src/protocol/` 仅剩 `amf0.ts` | — |
| SSR / Node 导入 | ✅ `import('./dist/fluxkit.js')` 正常 | — |

产物：

```
dist/fluxkit.js      182.00 kB │ gzip 48.68 kB
dist/fluxkit.umd.cjs 146.59 kB │ gzip 44.04 kB
dist/types/*.d.ts
```

软解 WASM 是**可选依赖**，不计入上述体积（运行时按需加载，约 165–300 KB）。

---

## 4. 单元测试（79 / 79）

| 文件 | 用例 | 结果 |
|---|---|:--:|
| `amf0.test.ts` | 基础类型/对象往返、多命令值编码、长字符串 0x0c 标记 | 3/3 ✅ |
| `codec.test.ts` | ASC 往返、ADTS 头解析、Annex-B↔AVCC、avcC/hvcC codec string | 5/5 ✅ |
| `flv.test.ts` | AVC+AAC 配置与关键帧、G.711 A-law 识别、Enhanced-RTMP HEVC tag | 3/3 ✅ |
| `fmp4.test.ts` | 视频 init（avc1）、AAC/MP3 esds、moof/mdat data_offset、B 帧 cts | 5/5 ✅ |
| `g711.test.ts` | A-law ±0、接近满幅、μ-law、归一化浮点 | 4/4 ✅ |
| `hevc.test.ts` | 1280×720 Main SPS、hvcC 往返、RFC 6381 codec string | 3/3 ✅ |
| `hls.test.ts` | master、VOD、直播/断点/加密标记、字节范围、断点序列、LL-HLS PART | 8/8 ✅ |
| `pipeline.test.ts` | Timeline 归零/负 CTS/断点重排、Segmenter 关键帧切分与时长 | 10/10 ✅ |
| `soft.test.ts` | High profile 拒绝、Baseline 参数集注入、libde265 参数集、模块缺失错误 | 4/4 ✅ |
| `backlog.test.ts` | 直播落后重同步：保留关键帧、整 GOP 丢弃、无关键帧等待 | 7/7 ✅ |
| `hls-aes.test.ts` | AES-128 往返/PKCS#7、错误密钥、隐式与显式 IV、AES-256-GCM | 7/7 ✅ |
| `subtitles.test.ts` | WebVTT cue、X-TIMESTAMP-MAP、异常块 | 3/3 ✅ |
| `abr.test.ts` | AVC/HEVC 分组、码率阶梯、缓冲滞回、直播阈值 | 10/10 ✅ |
| `ts.test.ts` | MPEG-TS PES 的 PTS/DTS 必须归属当前访问单元 | 1/1 ✅ |
| `config.test.ts` | `previewFirstFrame` 默认值与显式开启 | 2/2 ✅ |
| `http.test.ts` | fetchText/fetchBytes 超时转换为 HTTP_TIMEOUT | 2/2 ✅ |
| `hls-recovery.test.ts` | 瞬时 HLS 错误可恢复，加密/不支持错误保持致命 | 2/2 ✅ |
| `abr.test.ts` | ABR 缓冲滞回、降码率、升码率、吞吐不足、直播阈值、单码率 | 9/9 ✅ |
| `subtitles.test.ts` | WebVTT cue、X-TIMESTAMP-MAP、标记清理、非法 cue | 3/3 ✅ |

运行时间约 0.2 s。覆盖率重点：容器解析、编解码配置、时间线、分片、软解适配器、直播重同步。

---

## 5. 端到端测试（Chrome，28 / 28）

真实 `google-chrome --headless=new`，通过 CDP 断言「播放时间前进 + 解码帧数 + 分辨率 +
音频峰值」。Chrome 总墙钟时间 **71 s**（含公网拉流、本地 fixture、LL-HLS、HLS 不连续、两组 1080p 基准、UMD 构建和一次断线重连）。Firefox 见 5.4。

| # | 场景 | 协议 | 解码 | 分辨率 | fps* | 帧* | 丢帧 | 音频 | 耗时 | 结果 |
|---|---|---|---|:--:|---|--:|--:|---|--:|:--:|
| 1 | `hls-mse` | HLS (TS) | MSE | 1920×1080 | 57 | 57 | 16 | MSE AAC | 2.0 s | ✅ |
| 2 | `flv-mse` | HTTP-FLV | MSE | 640×360 | 25 | 25 | 0 | MSE AAC | 1.2 s | ✅ |
| 3 | `mp4-mse` | MP4 | MSE | 960×540 | 31 | 31 | 0 | MSE AAC | 1.6 s | ✅ |
| 4 | `hevc-software` | MP4 (HEVC) | **software** | 1280×720 | 33 | 33 | 0 | — | 1.2 s | ✅ |
| 5 | `h264-high-software` | MP4 (H.264 High) | **software · OpenH264** | 960×540 | 65 | 65 | 3 | — | 1.2 s | ✅ |
| 6 | `h264-high-worker` | MP4 (H.264 High) | **software · Worker** | 960×540 | 65 | 65 | 2 | — | 1.2 s | ✅ |
| 7 | `hevc-software-worker` | MP4 (HEVC) | **software · Worker** | 1280×720 | 33 | 33 | 0 | — | 1.2 s | ✅ |
| 8 | `hevc-umd-worker` | MP4 (HEVC) | **software · UMD · Worker** | 1280×720 | 34 | 34 | 0 | — | 1.2 s | ✅ |
| 9 | `hevc-1080p-main` | MP4 (HEVC 1080p) | **software** | 1920×1080 | 32 | 32 | 0 | — | 5.2 s | ✅ |
| 10 | `hevc-1080p-worker` | MP4 (HEVC 1080p) | **software · Worker** | 1920×1080 | 28 | 28 | 3 | — | 5.2 s | ✅ |
| 11 | `software-rate` | MP4 (HEVC) | **software** | 1280×720 | 33 | 33 | 0 | — | 3.2 s | ✅ |
| 12 | `canvas-seek` | HLS (fMP4) | **WebCodecs** | 960×540 | 60 | 60 | 12 | WebAudio AAC | 1.6 s | ✅ |
| 13 | `hevc-auto` | MP4 (HEVC) | **software** | 1280×720 | 33 | 33 | 0 | — | 1.2 s | ✅ |
| 14 | `mp4-webcodecs` | MP4 | WebCodecs | 960×540 | 35 | 35 | 0 | WebAudio AAC | 1.6 s | ✅ |
| 15 | `hls-fmp4` | HLS (fMP4 + 独立音轨) | MSE | 960×540 | 61 | 61 | 0 | MSE AAC | 1.2 s | ✅ |
| 16 | `hls-tracks` | HLS (双音轨 + WebVTT) | MSE | 960×540 | 61 | 61 | 0 | MSE AAC | 2.8 s | ✅ |
| 17 | `hls-abr` | HLS (双 variant + 手动切码率) | MSE | 960×540 | 63 | 63 | 0 | 无音轨 | 3.1 s | ✅ |
| 18 | `hls-discontinuity` | HLS (fMP4, 不连续 + 新 init) | MSE | 960×540 | 64 | 64 | 0 | 无音轨 | 4.2 s | ✅ |
| 19 | `llhls-parts` | HLS (LL-HLS, PART + blocking + AES) | MSE | 960×540 | 64 | 64 | 0 | 无音轨 | 1.6 s | ✅ |
| 20 | `hls-aes128` | HLS (AES-128, 隐式 + 显式 IV) | MSE | 960×540 | 63 | 63 | 0 | 无音轨 | 2.6 s | ✅ |
| 21 | `hls-aes256` | HLS (AES-256-GCM) | MSE | 960×540 | 64 | 64 | 0 | 无音轨 | 2.6 s | ✅ |
| 22 | `ws-flv` | WS-FLV（本地 WS server） | MSE | 640×360 | 26 | 26 | 0 | MSE AAC | 1.2 s | ✅ |
| 23 | `http-fmp4` | HTTP-FMP4（init+2 分片） | MSE | 960×540 | 64 | 64 | 0 | 无音轨 | 1.2 s | ✅ |
| 24 | `g711-tone` | HTTP-FLV | MSE | 640×360 | 27 | 27 | 0 | **G.711 峰值 49.2%** | 1.2 s | ✅ |
| 25 | `controls` | MP4 | MSE | 960×540 | 31 | 31 | 0 | MSE AAC | 2.8 s | ✅ |
| 26 | `reconnect` | HTTP-FLV（flaky server） | MSE | 640×360 | 24 | 24 | 0 | MSE AAC | 2.0 s | ✅ |
| 27 | `error-json` | 404 JSON | — | — | — | — | — | — | 0.4 s | ✅ |
| 28 | `hls-auto` | HLS (TS) | MSE | 1920×1080 | 57 | 57 | 13 | MSE AAC | 2.0 s | ✅ |

\* fps/帧数取自测试停止瞬间的 1 秒统计窗口，只用于证明解码在推进，不是基准分。
场景 9/10 的基准数值来自播放稳定后的 4 秒采样（见 5.3）。

补充说明：

- 场景 1 与 28 的 16/13 丢帧发生在 MSE 首帧缓冲阶段，之后稳定；
- 场景 5/6 使用同一段 H.264 High profile fMP4：libde265 不参与，
  OpenH264 WASM 在主线程/Worker 中均输出 960×540、65fps；
  主线程截图 **36 KB**，画布中心抽样平均亮度 **117**（非黑屏）；
- 场景 4 在软解/WebGL 渲染下调用 `player.snapshot()`，截图 **477 KB**；
- 场景 7 的 HEVC Worker 截图 **559 KB**；
- 场景 11 在 HEVC 软解上 `setPlaybackRate(2)`，2.01s 内媒体前进 4.02s；
- 场景 12 用 WebCodecs 加载 HLS VOD，`seek(6000)` 后 `currentTime = 6.3s`；
- 场景 16 切换 Spanish 独立音轨并开启 WebVTT 字幕，overlay 显示
  **“Hello from FluxKit”**；
- 场景 17 双 variant 400k/2000k，`setQuality` 两次均触发 `qualitychange`；
- 场景 18 的 `#EXT-X-DISCONTINUITY` + 新 init，4× 播放越过断点；
- 场景 19 的 LL-HLS：4 个 PART、3 次 blocking、0 次完整分片请求；
- 场景 20/21 的 AES-128 / AES-256-GCM 均在 4× 下越过第二段，
  各自只有 **1 次密钥请求**；
- 场景 25 截图 **790 KB**、1.2s 录制 **257 KB**；
- 场景 26 的 flaky FLV 断连后 1s 退避重连，`reconnects = 1`。

### 5.1 覆盖率（单元测试）

覆盖率只统计纯逻辑模块（codec / demux / remux / pipeline / protocol / render/backlog / soft / utils）；
renderer/source/player 依赖 DOM/网络，由 E2E 覆盖。

| 指标 | 结果 | 阈值 |
|---|---:|---:|
| Statements | 50.65% | 40% |
| Branches | 38.53% | 25% |
| Functions | 53.48% | 40% |
| Lines | 52.89% | 40% |

### 5.2 音频链路

| 指标（`stats`） | 场景 16 实测 | 说明 |
|---|---|---|
| `audioCodec` | G.711 A-law | FLV `soundFormat=7` |
| `decodedAudioFrames` | 2523 | Web Audio 解码帧数 |
| `audioPeak` | 0.492 | 最近 1 秒峰值，证明 PCM 不是静音 |
| `audioState` | running | AudioContext 已运行 |
| `audioPath` | webaudio | MSE 视频 + Web Audio 音频旁路 |
| `audioVolume` | 0（页面默认静音） | 峰值在增益前测量，不受静音影响 |

`audioPeak` 采用全量扫描（避免 1 kHz / 8 kHz 的整除步长混叠），并保留 3 秒，
避免 VOD 音频集中解码后峰值过快归零。

### 5.3 1080p 软解基准

同一段 1920×1080 HEVC 10s 样本，播放稳定后采样 4 秒：

| 路径 | 解码 fps | 丢帧 | 主线程最大间隔 |
|---|---:|---:|---:|
| 主线程软解 | 29.9 | 0 | **85 ms** |
| Worker 软解 | 30.7 | 2 | **52 ms** |

- 样本为 30fps，两条路径都能跟上；
- Worker 把解码和 YUV→RGBA 移出主线程后，最大主线程停顿从约 90ms 降到约 50ms；
- `bufferAhead` 在这组用例中约 8.5s，主要是本地文件被快速读入，不代表解码延迟；
- 直播路径另有「落后 >1s 跳到下一个关键帧」的重同步逻辑，由
  `test/backlog.test.ts` 覆盖；本机解码能跟上，所以基准中没有触发跳 GOP。

### 5.4 Firefox 158 矩阵

同一套 28 个场景通过 geckodriver / WebDriver 跑 Firefox 158，总墙钟 **59 s**，
全部通过。与 Chrome 的关键差异：

| 指标 | Chrome 154 | Firefox 158 |
|---|---|---|
| 场景 | 28/28 | 28/28 |
| MSE H.264 / AAC | ✅ | ✅ |
| WebCodecs H.264 | ✅ | ✅ |
| HEVC WASM 软解（主线程 / Worker / UMD） | ✅ | ✅ |
| HLS LL-HLS / AES-128 / 不连续 | ✅ | ✅ |
| HLS 音轨 / WebVTT 字幕 | ✅ | ✅ |
| 内置控制条截图 / 录制 | 777 KB / 257 KB | 695 KB / 334 KB |
| 1080p 主线程软解 | 29.9 fps / 85 ms | 30.2 fps / 90 ms |
| 1080p Worker 软解 | 30.7 fps / 52 ms | 30.0 fps / 56 ms |

- Firefox 的 MSE H.264 没有 Chrome 首帧阶段的 10–16 帧丢弃；
- Firefox 158 在 Linux 上提供 WebCodecs H.264，`mp4-webcodecs` 场景实际走
  `decoder: webcodecs`；
- Firefox 的 Worker / OffscreenCanvas / `ImageBitmap` 路径与 Chrome 一致；
- Firefox 录制容器由 MediaRecorder 决定，测试只断言 Blob 非空。

## 6. 功能覆盖矩阵

| 能力 | 自动化 | 证据 |
|---|:--:|---|
| HTTP-FLV | ✅ | `flv-mse` + 4K 摄像机手工验证 |
| WS-FLV | ✅ | `ws-flv` |
| MP4（faststart） | ✅ | `mp4-mse`、`mp4-webcodecs` |
| HTTP-FMP4 | ✅ | `http-fmp4` |
| HLS · TS | ✅ | `hls-mse`、`hls-auto` |
| HLS · fMP4 | ✅ | `hls-fmp4` |
| HLS · DISCONTINUITY / 新 init | ✅ | `hls-discontinuity`（时间戳回绕 + `EXT-X-MAP` 变更） |
| Canvas seek / 倍速 / PiP | ✅ 部分 | `canvas-seek`、`software-rate`；PiP 实现，E2E 受用户手势限制 |
| HLS · 音轨切换 | ✅ | `hls-tracks`（English ↔ Spanish） |
| HLS · WebVTT 字幕 | ✅ | `hls-tracks`（X-TIMESTAMP-MAP + DOM overlay） |
| HLS · ABR / 手动切码率 | ✅ | `hls-abr`（400k ↔ 2000k，`qualitychange`） |
| HLS · LL-HLS PART / blocking reload | ✅ | `llhls-parts`（4 个 PART、完整段 0 次请求） |
| HLS · AES-128 | ✅ | `hls-aes128`（隐式 IV + 显式 IV）、`hls-aes.test.ts` |
| HLS · AES-256-GCM | ✅ | `hls-aes256`（IV + ciphertext + tag）、`hls-aes.test.ts` |
| HLS 独立音轨 | ✅ | `hls-fmp4` |
| H.264 · MSE | ✅ | `mp4-mse`、`hls-*` |
| H.264 · WebCodecs | ✅ | `mp4-webcodecs` |
| H.265 · WASM 软解 | ✅ | `hevc-software`、`hevc-auto` |
| H.264 Main/High · WASM 软解 | ✅ | `h264-high-software`、`h264-high-worker`（OpenH264） |
| H.265 · MSE / WebCodecs | ⚠️ | 本机无平台 HEVC 解码器，未覆盖 |
| AAC | ✅ | MSE 与 WebCodecs 场景 |
| G.711 A-law / μ-law | ✅ 自动化 + 单元 | `g711-tone`（峰值 49.2%）、`g711.test.ts` |
| 音频诊断（peak/state/path） | ✅ 自动化 | `g711-tone` 的 `audio*` 指标 |
| 内置控制条 / 截图 / 录制 | ✅ | `controls`（截图 + 1.2s WebM 录制） |
| 404 / 服务端错误透传 | ✅ | `error-json` |
| 静音 / 音量（含 WebAudio 旁路） | ✅ 手工 | demo 「取消静音」 |
| Seek | ⚠️ 未自动化 | HLS VOD 重启逻辑未纳入 E2E |
| 断线重连 / 重试 | ✅ | `reconnect`（1 次断连后恢复） |
| 软解 Worker | ✅ | `hevc-software-worker` + `hevc-umd-worker`（`decodeWorker=true`） |
| 1080p 软解 / 主线程阻塞 | ✅ 基准 | `hevc-1080p-main`、`hevc-1080p-worker` |
| Chrome / Firefox 矩阵 | ✅ | 21/21 × 2（geckodriver / WebDriver） |
| 直播软解落后重同步 | ✅ 单元 | `backlog.test.ts`（按关键帧整 GOP 丢弃） |
| UMD 打包 | ✅ | `hevc-umd-worker`（`window.FluxKit` + Worker） |
| HLS 直播 reload | ⚠️ 未自动化 | 公开流为 VOD；断点本身已由 `hls-discontinuity` 覆盖 |

---

## 7. 专项 / 手工验证

### 7.1 ZLMediaKit 4K 摄像机（H.264 + G.711）

- URL：`/zlm/live/IPC_025.live.flv`（开发代理绕过自签证书）
- 结果：MSE 硬解，**3840×2160 @ 25 fps**，缓冲约 1.2 s
- 音频：`编码 = H.264 / G.711 A-law`，`音频帧` 322、`audioState = running`、
  `audioVolume = 100%`，但 `audioPeak = 0.7%`。
- 结合抓包统计（250 个音频 tag / 80,000 采样点，最大 168/32767、均值 17），
  结论是**摄像机麦克风未开/无输入**；播放器链路已由 1 kHz 测试音证明。

### 7.2 ZLMediaKit `.live.mp4`

- `/zlm/live/IPC_025.live.mp4` 返回 **404**：
  `{"success":false,"message":"无效的流地址"}`
- 判定：服务端未开启 HTTP-FMP4（`protocol.enable_fmp4=1`），不是播放器问题；
  `.live.ts` / `hls.m3u8` 同样未开启。
- 播放器已改为透传服务端 JSON 原因，并跳过 4xx 重试。

### 7.3 自签证书 / 301

- `http://` 301 → `https://`，证书链不受信，浏览器在 fetch 阶段拦截；
- 开发期通过 Vite `/zlm` 同源代理（`secure:false`）验证；
- 生产建议：受信任证书，或同源反向代理，或对媒体路径关闭 HTTPS 跳转。

### 7.4 静音与音频旁路

- 默认 `muted: true` 满足自动播放；
- `setMuted(false)` 同时恢复 `<video>` 与 Web Audio 的 gain；
- Demo 增加「取消静音」按钮，音量滑到 >0 也会自动取消静音。

---

## 8. 未覆盖与风险

| # | 风险 | 影响 | 建议 |
|---|---|---|---|
| 1 | HEVC 的 MSE / WebCodecs 硬件路径 | 本机无平台解码器，只验证了 WASM 软解 | 在 macOS/Windows Edge/Chrome 上补跑 |
| 2 | Safari / WebKit / 移动端 | Chrome + Firefox 已覆盖；Safari/WebKit 与移动端未跑 | 增加 Playwright WebKit / iOS 真机 |
| 3 | HLS 直播 playlist reload | 不连续本身已覆盖，滑动窗口 reload 未自动化 | 搭本地直播源 + 滚动窗口用例 |
| 4 | Seek（HLS VOD 重启、缓存外跳转） | 未自动化 | 增加 E2E seek 断言 |
| 5 | 多次/长时断线 | 只测了 1 次 1s 级断连 | 增加多次断连/长时间抖动用例 |
| 6 | 摄像机音源本身静音 | 听不到声音，但链路已由 1 kHz 测试音证明 | 在摄像机侧开启麦克风 |
| 7 | 4K 长时播放稳定性 | 未测泄漏/内存增长 | 1 小时 + heap snapshot |
| 8 | H.264 High 10-bit / 4:2:2 | OpenH264 主要覆盖 8-bit 4:2:0 | 需要额外 profile/WASM 支持 |
| 9 | Dolby ac-3/ec-3 | 明确不支持 | 按需实现 |
| 15 | SAMPLE-AES / DRM | 明确不支持 | 需要 EME / CENC 集成 |
| 14 | AES-128 依赖 WebCrypto 安全上下文 | 非 HTTPS/localhost 页面无法解密 | 明确报错；生产使用 HTTPS |
| 10 | MSE quota / 长时间 VOD trim | 未压测 | 大文件长时间播放 |
| 11 | 录制音频 | MediaRecorder 输出 WebM；静音时录到静音 | 需要声音时先取消静音 |
| 12 | 4K / 长时软解性能 | 1080p 已基准（30fps），4K 与 30 分钟长时未测 | 增加 4K 样本 + 长时内存/帧率压测 |
| 13 | LL-HLS `EXT-X-PRELOAD-HINT` | PART + blocking 已覆盖；预加载提示未使用 | 接入 PRELOAD-HINT 进一步降首帧延迟 |

---

## 9. 复现方式

```bash
cd /home/weichengmeng/project/fluxkit

npm ci
npm run typecheck          # 静态类型
npm test                   # 79 个单元测试
npm run build              # ESM + UMD + d.ts
npm run lint               # ESLint
npm run format:check       # Prettier
npm run test:coverage      # 覆盖率（带阈值）
npm run test:e2e           # 28 个真实 Chrome 场景
npm run test:e2e:firefox   # 28 个真实 Firefox 场景（geckodriver）
```

`test:e2e` 需要 Chrome 与公网（会下载公开 HLS/FLV/MP4 流和一段 720p HEVC 样本），
并把测试 fixture 缓存在 `/tmp`。默认使用 `google-chrome`，可用 `CHROME_BIN` 覆盖。
`test:e2e:firefox` 需要 Firefox + geckodriver，可用 `GECKODRIVER` / `FIREFOX_BIN` 指定路径。

---

## 10. 结论

- 核心链路（解封装 → 时间线 → 分片 → MSE/WebCodecs/软解）全部通过真实流验证；
- G.711 音频链路通过 1 kHz 测试音验证（峰值 49.2%），并新增 peak/state/path 诊断；
- 内置控制条、截图、WebM 录制通过真实浏览器 API 验证；
- H.265 在无平台解码器的环境能自动落到 libde265 软解并稳定播放，
  Worker 路径（ESM / UMD）和 1080p 30fps 均在真实 Chrome 中验证；
- HTTP-FLV / WS-FLV / MP4 / HTTP-FMP4 / HLS(TS/fMP4) 六类输入均有自动化覆盖；
- G.711、4xx 错误透传、静音同步等近期改动验证通过；
- 剩余风险集中在**平台/浏览器矩阵**与**直播异常路径**，不影响当前功能正确性。
