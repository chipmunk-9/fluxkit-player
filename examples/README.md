# Examples

| 文件 | 说明 |
|---|---|
| [minimal.html](./minimal.html) | 单文件 UMD 示例：输入 URL、播放、错误提示 |
| [local-flv.html](./local-flv.html) | 本地 UMD 播放页：HTTP-FLV / H.265，WASM 解码器已内置在 dist |
| [react/FluxPlayer.tsx](./react/FluxPlayer.tsx) | React 函数组件封装 |
| [vue/FluxPlayer.vue](./vue/FluxPlayer.vue) | Vue 3 `<script setup>` 封装 |
| [soft-worker.js](./soft-worker.js) | 软解 Worker 入口（配合 `softDecode.worker`） |

## 本地跑 minimal.html

```bash
npm run build          # 生成 dist/
python3 -m http.server 8080
# 打开 http://localhost:8080/examples/minimal.html
```

两个 HTML 示例都从 `../dist/fluxkit.umd.cjs` 加载；WASM 解码器已包含在构建产物中，不访问任何 CDN。

首次使用先安装依赖并构建：

```bash
npm install
npm run build
```

## Worker 软解

默认 WASM 解码器已经打进包内；下面的 `modules` 只在你要替换成自己的构建时需要。

```js
// soft-worker.js
import { installSoftWorker } from 'fluxkit-player';
installSoftWorker(self);
```

```ts
new FluxKit('#stage', {
  softDecode: {
    worker: '/soft-worker.js',
    modules: {
      // 只有要换用自己的 WASM 构建时才需要；默认已内置
      hevc: '/vendor/libde265/libde265.mjs',
      avc: '/vendor/h264bsd/h264bsd.mjs',
    },
  },
});
```

Vite 用户可以用 `?worker`：

```ts
import SoftWorker from './soft-worker?worker';
softDecode: { worker: () => new SoftWorker(), modules: { ... } }
```

## 本地独立播放页

`local-flv.html` 不依赖构建工具，但需要先执行 `npm install && npm run build`，
并通过本地静态服务器打开（不能直接 `file://`，否则 ESM/WASM 会被拦截）：

```bash
python3 -m http.server 8080
# http://localhost:8080/examples/local-flv.html
```

播放器和 WASM 解码器都来自本地 `dist`，不会请求 unpkg/jsdelivr。HTTP 摄像机仍需 CORS，或通过同源反向代理播放。

## 更完整的示例

`demo/` 是完整演示页（协议预设、解码器切换、统计面板、静音、WASM 软解）：

```bash
npm run dev
```
