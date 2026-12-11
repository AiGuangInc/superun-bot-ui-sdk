# 从公开源码发布 npm 包

公开仓库使用 `main` 分支。包名为 `@superun/bot`，Git 标签为 `v<package.json 中的版本>`。维护者从对应标签的干净检出构建，正式版本使用 `latest`，预发布版本使用独立的 dist-tag。

## 本地验收

在安装了 Node.js 22.14+ 和 pnpm 11.0.8 的环境中运行以下命令。打包只写本地文件。

```sh
pnpm install --frozen-lockfile --registry=https://registry.npmjs.org/
pnpm check
npm pack --dry-run
npm pack
```

检查压缩包中的 JS、类型、样式、README、许可证、第三方声明和包元数据。在空项目安装该 `.tgz` 和 React 18.2，验证根入口、`/core`、`/react`、`/ui` 与 `/ui/styles.css`。源码、测试、本地环境文件和示例构建不需要随 npm 包分发。

## 发布正式版

确认版本与 Git 标签一致，使用有 `@superun` 发布权限的 npm 账号并完成 npm 要求的身份验证。以下发布命令只在决定正式发布时执行，使用上一步实际验收的压缩包。以下命令针对正式版本。

```sh
version=$(node -p "require('./package.json').version")
test "$(git describe --tags --exact-match)" = "v${version}"
npm whoami --registry=https://registry.npmjs.org/
npm publish "./superun-bot-${version}.tgz" --registry=https://registry.npmjs.org/ --access public --tag latest
npm view "@superun/bot@${version}" version dist.integrity --registry=https://registry.npmjs.org/
npm view @superun/bot dist-tags --registry=https://registry.npmjs.org/
```

发布后在空项目从公网安装确切版本并重复入口验证。npm 的公开包说明见[发布 scoped public package](https://docs.npmjs.com/creating-and-publishing-scoped-public-packages/)。不要在仓库中保存发布令牌。
