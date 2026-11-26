# 发布到 npm

## 包名

`fluxkit` 在 npm 上已被一个无关的通用工具包占用（`fluxkit@0.2.1`），因此本项目发布为：

```
fluxkit-player
```

类名与全局变量仍然是 `FluxKit`。

## 发布前检查

```bash
npm run typecheck
npm test
npm run build
npm pack --dry-run     # 确认只包含 dist / README / CHANGELOG / LICENSE
```

`prepublishOnly` 会自动再跑一遍 typecheck、单元测试和构建。

## 登录

本机默认 registry 是 `registry.npmmirror.com`（只读镜像，不能发布）。
`package.json` 里的 `publishConfig.registry` 已固定为官方 npm，登录时也要指定官方地址：

```bash
npm login --registry=https://registry.npmjs.org
npm whoami --registry=https://registry.npmjs.org
```

> 如果账号开启了 2FA，发布时追加 `--otp=123456`。

## 发布

```bash
npm publish
```

`publishConfig` 会保证上传到 `https://registry.npmjs.org`，并且 `access: public`。

发布后验证：

```bash
npm view fluxkit-player --registry=https://registry.npmjs.org
npm i fluxkit-player@0.1.0 --registry=https://registry.npmjs.org
```

## 版本

```bash
npm version patch   # 0.1.0 -> 0.1.1
npm version minor   # 0.1.0 -> 0.2.0
npm publish
```

## 使用 scope（可选）

如果你更希望用 `@your-name/fluxkit`：

1. 把 `package.json` 的 `name` 改成 `@your-name/fluxkit`；
2. 保持 `publishConfig.access = "public"`；
3. `npm publish`（scoped 包默认私有，`access: public` 已处理）。

## 发布内容

`package.json` 的 `files` 仅包含：

```
dist/          ESM + UMD + d.ts
README.md
CHANGELOG.md
LICENSE
```

`demo/`、`e2e/`、`docs/`、测试与源码不会进入 npm 包。

## 回滚

npm 允许在 72 小时内 unpublish：

```bash
npm unpublish fluxkit-player@0.1.0
```

更推荐发布一个修复版本（`npm version patch && npm publish`），不要依赖 unpublish。
