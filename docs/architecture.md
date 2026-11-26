# FluxKit 架构说明

## 1. 分层

```
URL
 │  协议探测（扩展名 / 显式配置 / Content-Type 纠错）
 ▼
Source           source/stream.ts  source/hls.ts  source/rtsp.ts  source/rtmp.ts
 │               负责“字节从哪来”：HTTP 流、WebSocket、HLS 分片调度、RTSP/RTP、RTMP chunk
 ▼
Demuxer          demux/flv.ts  demux/mp4.ts  demux/ts.ts
 │               负责“字节是什么”：轨道配置（avcC/hvcC/ASC）+ 访问单元（AVCC）
 ▼
Timeline         pipeline/timeline.ts
 │               归零、单调 DTS、跨轨对齐
 ▼
Segmenter        pipeline/segmenter.ts
 │               按视频关键帧切成 ~500ms 的段
 ▼
Renderer         render/mse.ts  render/webcodecs.ts
                 编码数据 → 画面 + 声音
```

`player.ts` 只做编排：选择 Source、协商 Renderer、转发事件、统计。

## 2. 统一数据模型

```ts
interface VideoTrack {
  kind: 'video';
  id: number;                 // MP4 track id
  codec: 'avc' | 'hevc';
  timescale: number;          // 该轨道 dts/pts 的时钟频率
  width: number; height: number;
  codecPrivate: Uint8Array;   // avcC 或 hvcC
}

interface Sample {
  trackId: number;
  dts: number; pts: number;   // 以 track.timescale 为单位
  duration: number;
  keyframe: boolean;
  data: Uint8Array;           // 视频：4 字节长度前缀的 NAL；音频：裸 AAC 帧
}
```

所有容器都归一到这个模型，因此新增一种协议只需要写一个 demuxer。

- **FLV**：时间戳单位 ms（timescale = 1000），视频已经是 AVCC，音频需要拆
  `AudioSpecificConfig`。
- **MPEG-TS**：时间戳 90 kHz，Annex-B 需要转 AVCC，SPS/PPS 需要组装成
  `avcC` / `hvcC`。
- **MP4/fMP4**：沿用文件自带 timescale，`stsd` 里直接拿配置记录。
- **RTP**：视频 90 kHz，音频采样率；H.264 FU-A / STAP-A、H.265 FU/AP、
  AAC AU-header 都在 `protocol/rtp.ts` 里重组为访问单元。

## 3. fMP4 封装

`remux/fmp4.ts` 自己写 ISO BMFF box，不依赖任何库。

初始化段（每个 SourceBuffer 一份，单轨）：

```
ftyp
moov
 ├─ mvhd
 ├─ trak
 │   ├─ tkhd
 │   └─ mdia
 │       ├─ mdhd / hdlr
 │       └─ minf
 │           ├─ vmhd | smhd
 │           ├─ dinf > dref > url
 │           └─ stbl
 │               ├─ stsd > avc1|hvc1|mp4a (+ avcC/hvcC/esds)
 │               ├─ stts / stsc / stsz / stco   （空表）
 └─ mvex > trex
```

媒体段：

```
moof
 ├─ mfhd  sequence_number
 └─ traf
     ├─ tfhd  flags=0x020000 (default-base-is-moof)
     ├─ tfdt  version=1, baseMediaDecodeTime = 段首 dts
     └─ trun  version=1, flags=0x000f01
              每样本：duration / size / flags / compositionTimeOffset
mdat  各样本数据顺序拼接
```

要点：

- `trun.data_offset` 是相对于 `moof` 起点的偏移，等于 `moof.size + 8`；
  先写一遍占位、算出大小，再重写一次。
- 关键帧 `sample_flags = 0x02000000`，非关键帧 `0x01010000`。
- B 帧用 `trun` v1 的有符号 composition offset。
- 每个 SourceBuffer 只 append 单轨的初始化段，避免 MSE 对多轨 init 的限制。

## 4. 时间线

不同协议的起始时间戳千差万别（TS 可能从 90 万开始，RTP 是随机值）。
`Timeline` 在第一条样本到来时算出基准：

```
baseMs = firstSample.dtsMs - startMs
normalized = (dtsMs - baseMs) * timescale / 1000
```

- 首次播放 `startMs = 0`，于是媒体从 0 开始。
- HLS 跳转重启时 `startMs = seekMs`，新数据仍然落在原媒体时间轴上，
  再把 `video.currentTime` 设到 `seekMs / 1000`。
- DTS 不单调时向后推 1 个 tick，避免 MSE 卡死。
- 33-bit 回绕在 TS/RTP demuxer 里用 `wrapOffset` 展开。

## 5. 解码器协商

```
decoder: 'mse'       → 只用 MSE，失败即报错
decoder: 'webcodecs' → 只用 WebCodecs
decoder: 'native'    → 直接 <video src>
decoder: 'auto'
   1. 所有轨道 mime 都通过 MediaSource.isTypeSupported
        → MseRenderer
   2. VideoDecoder.isConfigSupported 通过
        → WebCodecsRenderer（canvas + WebAudio）
   3. mp4 / hls 且 allowNativeFallback
        → <video src="…">
   4. 抛出 NO_DECODER
```

MSE 失败会自动尝试下一条路径，因此 H.265 在 Chrome 上会先试 MSE（可能
true，取决于平台），否则落到 WebCodecs。

## 6. 直播低延迟

- `segmentDuration`（默认 500ms）控制 MSE 分片大小，越小首帧越快。
- 播放时每秒统计 `bufferAhead`；超过 `liveBufferTarget × 2` 时把
  `playbackRate` 提到 1.06 追帧，回到目标值后恢复 1.0。
- HLS 直播按 `targetDuration / 2` 轮询播放列表，只拉取新序列号。
- HLS VOD 在缓冲领先 30s 时暂停拉流，避免整部电影进内存。

## 7. 错误传播

- `FluxKitError` 带 `code`，例如 `MP4_MOOV_AT_END`、`MSE_UNSUPPORTED_CODEC`。
- Source 的 `onError` 会先尝试协议纠正（`SWITCH_PROTOCOL`）与解码降级，
  都失败才 `emit('error')` 并 reject `load()` 的 Promise。
- 解码器内部错误通过 `onError` 回调上抛，不会静默丢帧。

## 8. 扩展点

新增容器：实现 `Demuxer`（`push` / `flush` / `reset`），在
`source/stream.ts` 里按协议选择它，其余流程不变。

新增传输：实现 `MediaSourceLike`（`start` / `stop` / `live` / `duration`），
在 `player.createSource()` 注册。

新增解码器：实现 `Renderer`（`attach` / `write` / `destroy` / `stats`），
在 `player.createRenderer()` 加入协商顺序。
