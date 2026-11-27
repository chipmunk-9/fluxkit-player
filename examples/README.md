# Examples

| 文件 | 说明 |
|---|---|
| [minimal.html](./minimal.html) | 单文件 UMD 示例：输入 URL、播放、错误提示 |
| [react/FluxPlayer.tsx](./react/FluxPlayer.tsx) | React 函数组件封装 |
| [vue/FluxPlayer.vue](./vue/FluxPlayer.vue) | Vue 3 `<script setup>` 封装 |
| [soft-worker.js](./soft-worker.js) | 软解 Worker 入口（配合 `softDecode.worker`） |

## 本地跑 minimal.html

```bash
npm run build          # 生成 dist/
python3 -m http.server 8080
# 打开 http://localhost:8080/examples/minimal.html
```

`minimal.html` 默认引用 CDN；本地调试把 script 改成 `../dist/fluxkit.umd.cjs`。

## Worker 软解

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
      hevc: 'https://cdn.jsdelivr.net/npm/@yume-chan/libde265@1.0.0/libde265.mjs',
      avc: 'https://cdn.jsdelivr.net/npm/@yume-chan/h264bsd@1.1.1/h264bsd.mjs',
    },
  },
});
```

Vite 用户可以用 `?worker`：

```ts
import SoftWorker from './soft-worker?worker';
softDecode: { worker: () => new SoftWorker(), modules: { ... } }
```

## 更完整的示例

`demo/` 是完整演示页（协议预设、解码器切换、统计面板、静音、WASM 软解）：

```bash
npm run dev
```
