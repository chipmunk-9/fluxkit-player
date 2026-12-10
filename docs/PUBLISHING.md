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
npm pack --dry-run     # 确认包内容与 docs/PUBLISHING.md 的说明一致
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
npm i fluxkit-player@0.1.11 --registry=https://registry.npmjs.org
```

## 版本

```bash
npm version patch   # 0.1.11 -> 0.1.12
npm version minor   # 0.1.11 -> 0.2.0
npm publish
```

## 使用 scope（可选）

如果你更希望用 `@your-name/fluxkit`：

1. 把 `package.json` 的 `name` 改成 `@your-name/fluxkit`；
2. 保持 `publishConfig.access = "public"`；
3. `npm publish`（scoped 包默认私有，`access: public` 已处理）。

## 发布内容

`package.json` 的 `files` 包含：

```
dist/          ESM + UMD + d.ts
docs/          使用指南、架构、测试报告与发布说明
examples/      React / Vue / Worker 示例
README.md / README.en.md
CHANGELOG.md
THIRD-PARTY-NOTICES.md
LICENSE
```

`demo/`、`e2e/`、`test/`、`src/` 不会进入 npm 包；`docs/test-logs/` 会随文档一起发布。

## 推送到 GitHub

默认分支为 `main`，仓库地址：

```bash
git remote add origin git@github.com:chipmunk-9/fluxkit-player.git
git push -u origin main --tags
```

首次发布后，在 GitHub 仓库的 **Releases** 里用 `v0.1.11` 标签创建 Release，
发布说明可直接复制 `CHANGELOG.md` 的 `[0.1.11]` 小节。

## GitHub Pages 演示

`main` 分支每次推送都会触发 `.github/workflows/pages.yml`：

1. `npm run build:demo` 构建 `demo-dist/`；
2. 上传为 Pages artifact；
3. 部署到 <https://chipmunk-9.github.io/fluxkit-player/>。

本地预览静态构建：

```bash
npm run build:demo
npx vite preview --config vite.demo.config.ts
```

## GitHub Actions 自动发布

仓库包含 `.github/workflows/publish.yml`：

- 在 GitHub 创建 **Release**（或手动 workflow_dispatch）触发；
- 需要仓库 Secret `NPM_TOKEN`（Granular Token，带 **Bypass 2FA**）；
- 使用 `npm publish --provenance --access public`，并生成供应链 provenance；
- 发布前会检查该版本是否已存在于 npm，已存在则跳过 `npm publish`，
  因此给已发布版本补建 GitHub Release 不会让 workflow 失败；
- 没有配置 `NPM_TOKEN` 时也会跳过发布并给出 warning，而不是让 workflow 报错。

```bash
git tag v0.1.11 && git push origin v0.1.11
# GitHub → Releases → Draft a new release → Publish
```

## 回滚

npm 允许在 72 小时内 unpublish：

```bash
npm unpublish fluxkit-player@0.1.11
```

更推荐发布一个修复版本（`npm version patch && npm publish`），不要依赖 unpublish。

## 常见问题

### `npm login` 登不上 / 一直转圈

本机 `~/.npmrc` 里可能是 `registry=https://registry.npmmirror.com`（只读镜像）。
登录和发布都要显式指定官方 registry：

```bash
npm login --registry=https://registry.npmjs.org
npm whoami --registry=https://registry.npmjs.org
```

### E403: Two-factor authentication or granular access token with bypass 2fa enabled is required

npm 现在要求发布时提供 2FA 或一个带 **Bypass 2FA** 的 Granular Token，
即使 `npm profile get` 显示 `tfa: false` 也可能触发。两种解法：

1. **开 2FA**（验证器 App），然后：

   ```bash
   npm publish --otp=123456
   ```

2. **Granular Access Token**（推荐 CI/自动化）：

   - npmjs.com → Access Tokens → Generate New Token → **Granular Access Token**
   - Permissions：**Read and write**
   - Packages：**All packages**（或只选 `fluxkit-player`）
   - ✅ **Bypass two-factor authentication for automation**

   ```bash
   npm config set //registry.npmjs.org/:_authToken=npm_你的token
   npm publish
   ```

> npm 已预告 Bypass 2FA token 将在 **2027 年 1 月**停用；
> 长期方案是 2FA + OTP，或 GitHub Actions 的 Trusted Publishing（OIDC）。
