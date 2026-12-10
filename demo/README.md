# FluxKit Demo

```bash
npm run dev        # http://localhost:5173
npm run build:demo # 静态构建到 demo-dist/
```

在线演示：<https://chipmunk-9.github.io/fluxkit-player/>

也支持分享链接直接加载流：

```text
https://chipmunk-9.github.io/fluxkit-player/?url=https://example.com/live.m3u8&decoder=mse
```

## 预设

| 预设                    | 说明                                   |
| ----------------------- | -------------------------------------- |
| HLS · H.264 (mux)       | HLS TS + AAC                           |
| HLS · fMP4              | fMP4 分片 + 独立音轨                   |
| MP4 · H.264             | 普通 MP4                               |
| HEVC · 720p（软解测试） | H.265，本地文件，用来观察 MSE/软解切换 |
| HTTP-FLV · 360p         | 公开 FLV 点播                          |

## 画面内控制条

播放器启用了 `controls: true`，鼠标移到画面上会出现：

播放 / 暂停、停止、进度条（VOD 可拖）、音量 / 静音、**截图**、**录制**、全屏。
录制输出 WebM；静音状态下录到的音频也是静音。

## 自签证书源站

如果源站是自签 HTTPS，浏览器会在 `fetch` 阶段拦截。开发时可以走 Vite 同源代理：

```bash
FLUXKIT_DEV_PROXY_TARGET=https://192.168.1.10 npx vite
# /zlm/live/x.flv -> https://192.168.1.10/zlm/live/x.flv
```

生产环境请使用受信任证书，或把播放页与媒体放在同一域名下。

## 本地 HTTP 摄像机 / 跨域

GitHub Pages 的 demo 是 HTTPS 页面，浏览器不允许它直接 `fetch` 一个
`http://192.168.x.x/live.flv`（mixed content），而且大多数摄像机也不返回
`Access-Control-Allow-Origin`。

在本机启动代理：

```bash
npm run proxy
# FluxKit demo proxy: http://127.0.0.1:8787/?url=<encoded-url>
```

然后在 demo 里勾选「本地代理」，直接填：

```text
http://192.168.1.64/live.flv
```

页面会自动转换成：

```text
http://127.0.0.1:8787/?url=http%3A%2F%2F192.168.1.64%2Flive.flv
```

代理会转发 `Range` 请求、补上 CORS 头，并重写 HLS 播放列表里的相对分片地址；
FLV / MP4 / HLS 都可以走它。

> 代理只监听 `127.0.0.1`，不会暴露到局域网。端口可用
> `FLUXKIT_PROXY_PORT=8888 npm run proxy` 修改，同时改 demo 里的代理地址。

## 素材版权

`bbb-hevc.mp4` 为 **Big Buck Bunny**（© Blender Foundation），
采用 [CC-BY 3.0](https://creativecommons.org/licenses/by/3.0/) 许可，
720p HEVC 转码来自 <https://test-videos.co.uk/vids/bigbuckbunny/mp4/h265/720/>。
仅用于演示 H.265 软解。
