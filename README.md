# pi-extensions

个人 Pi 扩展合集，使用 Bun workspace 管理。每个扩展都是一个独立的 Pi package，仓库根目录同时聚合所有扩展，便于整仓加载。

## 扩展导航

| 扩展                                                            | 状态   | 说明                                                                       |
| --------------------------------------------------------------- | ------ | -------------------------------------------------------------------------- |
| [`autofill-model-metadata`](./packages/autofill-model-metadata) | 可用   | 从 [models.dev](https://models.dev) 为 Pi 自定义 Provider 补全模型元数据。 |
| [`openai-server-compact`](./packages/openai-server-compact)     | 开发中 | OpenAI 服务端压缩扩展，目前仅包含基础包骨架。                              |

## 目录结构

```text
.
├── packages/                 # 每个子目录是一个独立扩展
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

Pi 的 Git package 以整个仓库为安装单位，因此仍会下载完整仓库，但可以只加载指定扩展。安装后运行 `pi config`，在资源列表中禁用不需要的扩展即可。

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

## 致谢与来源

`autofill-model-metadata` 的设计和实现参考了 [opencode-auto-model-config](https://github.com/chisaato/opencode-auto-model-config)，这是一个为 OpenCode 提供类似模型元数据自动填充功能的插件。感谢原作者 chisaato 的工作与启发。

模型元数据来自 [models.dev](https://models.dev)。数据准确性和更新频率由 models.dev 提供；代理服务的实际限制可能不同，应以服务商文档为准，并在 `models.json` 中使用用户覆盖字段进行修正。

## 许可证

各扩展独立声明许可证。`autofill-model-metadata` 基于其目录内的 [MIT 许可证](./packages/autofill-model-metadata/LICENSE) 发布；未声明许可证的扩展默认不授予再分发许可。
