# FluxKit 文档

| 文档 | 内容 |
|---|---|
| [../README.md](../README.md) | 安装、快速开始、API、协议/解码矩阵 |
| [在线演示](https://chipmunk-9.github.io/fluxkit-player/) | 浏览器直接播放 HLS / FLV / MP4 / HEVC |
| [USAGE.md](./USAGE.md) | 面向业务的使用指南：协议、React/Vue、音频、排错 |
| [../README.en.md](../README.en.md) | English README |
| [architecture.md](./architecture.md) | 分层架构、fMP4 封装、时间线、解码协商、WASM 软解 |
| [TEST-REPORT.md](./TEST-REPORT.md) | 全量测试报告（75 单元 / 28 E2E） |
| [test-logs/](./test-logs/) | 测试原始日志与环境探测结果 |
| [PUBLISHING.md](./PUBLISHING.md) | npm 发布流程与包名说明 |
| [../CONTRIBUTING.md](../CONTRIBUTING.md) | 贡献指南 |
| [../SECURITY.md](../SECURITY.md) | 安全策略 |
| [../THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md) | 第三方许可证（LGPL/Apache/BSD/CC-BY） |

## 一分钟上手

```bash
npm install fluxkit-player
```

```ts
import { FluxKit } from 'fluxkit-player';

const player = new FluxKit('#stage', { decoder: 'auto' });
await player.load('https://example.com/live/room1.flv');
```

软解是可选的：

```bash
npm install @yume-chan/libde265 @yume-chan/h264bsd @enaium/openh264-kmp
```

## 包结构

```
dist/
  fluxkit.js          ESM
  fluxkit.umd.cjs     UMD / CommonJS
  types/              .d.ts
```
