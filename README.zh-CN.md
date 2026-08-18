# pi-extensions

[English](README.md) | 简体中文

个人 Pi 扩展合集，使用 Bun workspace 管理。每个扩展都是一个独立的 Pi package；共享代码放在不含 Pi 入口的普通 workspace 包中。仓库根目录聚合所有扩展，便于整仓加载。

## 扩展导航

| 扩展                                                            | 状态 | 说明                                                                                         |
| --------------------------------------------------------------- | ---- | -------------------------------------------------------------------------------------------- |
| [`autofill-model-metadata`](./packages/autofill-model-metadata) | 可用 | 从 [models.dev](https://models.dev) 为 Pi 自定义 Provider 补全模型元数据。                   |
| [`gpt-enhance`](./packages/gpt-enhance)                         | 可用 | 提供 Responses 请求增强，包括实验性的服务端压缩、Fast mode、提示提升和可选的 `apply_patch`。 |

Codex 元数据由独立的 [`pi-codex-gpt-metadata`](./packages/codex-gpt-metadata) 目录维护，并由 [`pi-autofill-model-metadata`](./packages/autofill-model-metadata) 注册。该目录是普通 npm 依赖，而不是 Pi 扩展，因此有意不出现在 Pi package gallery 中。`pi-gpt-enhance` 既不提供也不依赖该元数据包。

> [!WARNING]
> `pi-gpt-enhance` 的服务端压缩仍处于实验阶段，目前仍然存在已知问题。请保留 Pi 原生本地压缩回退。

> [!TIP]
> 我们正在寻找一款美观的 Pi status bar，以及一键兼容 `gpt-enhance` 状态的方案。如果你正在维护或愿意推荐合适的状态栏，欢迎[打开 Issue](https://github.com/peach0x33a/pi-extensions/issues)。

## 目录结构

```text
.
├── packages/                 # 独立扩展及不含 Pi 入口的共享包
├── scripts/                  # 仓库维护脚本
├── package.json              # 根 workspace 与整仓 Pi manifest
├── bun.lock                  # 全仓唯一依赖锁文件
└── tsconfig.base.json        # 所有扩展共享的 TypeScript 配置
```

## 环境要求

- Node.js 22.19 或更高版本
- Bun 1.3.8 或更高版本
- Pi 0.83 或兼容版本

## 开始使用

安装依赖：

```bash
bun install
```

创建一个扩展：

```bash
bun run new my-extension
```

如需指定 npm 包名，可以传入第二个参数：

```bash
bun run new my-extension @your-scope/pi-my-extension
```

脚手架会创建 `packages/my-extension`。编辑 `src/index.ts` 后，可临时加载该扩展：

```bash
pi -e ./packages/my-extension
```

也可以临时加载仓库内的全部扩展：

```bash
pi -e .
```

## 常用命令

```bash
bun run check          # 格式、类型和测试检查
bun run format         # 格式化仓库
bun run typecheck      # 检查所有含 typecheck 脚本的 workspace
bun run test           # 测试所有含 test 脚本的 workspace
```

## 包约定

- 新扩展入口统一为 `packages/<name>/src/index.ts`；迁入的既有扩展可以暂时保留根级 `index.ts`。
- 共享 workspace 包不得声明 `pi.extensions`，也不得使用会被根 manifest 匹配的 `src/index.ts` 入口。
- Pi 自带的包放入 `peerDependencies`，版本范围使用 `*`，避免重复安装运行时。
- 第三方运行时依赖放入对应扩展的 `dependencies`，不能只放在根目录。
- 新扩展默认带有 `"private": true`。发布到 npm 前应移除该字段，并补充许可证、仓库和发布配置。
- 扩展由 Pi 直接加载 TypeScript，一般不需要构建步骤。

## 安装整个仓库

本地开发可以使用 `pi -e .`。需要持久安装时，使用仓库绝对路径：

```bash
pi install /absolute/path/to/pi-extensions
```

从 GitHub 全局安装仓库内的全部扩展：

```bash
pi install git:github.com/peach0x33a/pi-extensions
```

只写入当前项目的 `.pi/settings.json`：

```bash
pi install -l git:github.com/peach0x33a/pi-extensions
```

不写入配置、仅临时试用：

```bash
pi -e git:github.com/peach0x33a/pi-extensions
```

安装后可更新到仓库的最新版本：

```bash
pi update --extensions
```

需要固定版本时，在地址后添加 tag 或 commit，例如 `git:github.com/peach0x33a/pi-extensions@v0.1.0`。

### 只启用一个扩展

发布到 npm 后，可以真正只安装单个扩展而不下载 monorepo：

```bash
pi install npm:pi-autofill-model-metadata
```

通过 Git 安装时，Pi 的 Git package 以整个仓库为安装单位，因此仍会下载完整仓库，但可以只加载指定扩展。安装后运行 `pi config`，在资源列表中禁用不需要的扩展即可。

也可以把以下 package filter 合并到全局 `~/.pi/agent/settings.json`，只启用 `autofill-model-metadata`：

```json
{
  "packages": [
    {
      "source": "git:github.com/peach0x33a/pi-extensions",
      "extensions": ["packages/autofill-model-metadata/index.ts"]
    }
  ]
}
```

如果只想在当前项目启用，将相同配置写入项目的 `.pi/settings.json`。其他扩展的入口路径可以从上面的[扩展导航](#扩展导航)进入对应目录，并查看其 `package.json` 中的 `pi.extensions` 字段。

## 发布到 npm

[Publish packages](./.github/workflows/publish.yml) workflow 会在发布 GitHub Release 或手动触发时执行以下步骤：

1. 安装锁定依赖并运行 `bun run check`。
2. 自动发现所有未设置 `"private": true` 的 workspace。
3. 使用各包的 `files` 白名单运行 `npm pack --dry-run`。
4. 跳过 npm 上已经存在的相同版本。
5. 使用 npm provenance 发布其余包。

首次发布的 npm 包尚不能配置 trusted publisher，因此需要先创建一个具有该包读写权限并允许绕过 2FA 的 npm granular access token，再保存为仓库 secret：

```bash
gh secret set NPM_TOKEN --repo peach0x33a/pi-extensions
```

首次发布成功后，在 npm 包设置中添加 GitHub Actions trusted publisher：

- Organization or user：`peach0x33a`
- Repository：`pi-extensions`
- Workflow filename：`publish.yml`
- Allowed action：`npm publish`

确认 OIDC 发布成功后，删除长期 token：

```bash
gh secret delete NPM_TOKEN --repo peach0x33a/pi-extensions
```

workflow 在存在 `NPM_TOKEN` 时使用 token；secret 删除后，npm CLI 会通过 `id-token: write` 权限使用 trusted publishing。发布新版本时，先更新对应扩展 `package.json` 的 `version`，再发布一个 GitHub Release；也可以在 Actions 页面手动运行 `Publish packages`。Pi 直接加载 TypeScript 源码，因此这里的构建步骤是类型检查、测试和 npm tarball 内容校验，不会生成 JavaScript 构建目录。

## 致谢与来源

`autofill-model-metadata` 的设计和实现参考了 [opencode-auto-model-config](https://github.com/chisaato/opencode-auto-model-config)，这是一个为 OpenCode 提供类似模型元数据自动填充功能的插件。感谢原作者 chisaato 的工作与启发。

模型元数据来自 [models.dev](https://models.dev) 或基于 [OpenAI Codex CLI](https://github.com/openai/codex) 的独立 `pi-codex-gpt-metadata` 目录，并由 `pi-autofill-model-metadata` 注册。数据准确性和更新频率由各自上游提供；代理服务的实际限制可能不同，应以服务商文档为准，并在 `models.json` 中使用用户覆盖字段进行修正。

## 许可证

各扩展独立声明许可证。`autofill-model-metadata` 基于其目录内的 [MIT 许可证](./packages/autofill-model-metadata/LICENSE) 发布；未声明许可证的扩展默认不授予再分发许可。
