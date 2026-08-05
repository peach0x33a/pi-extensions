# pi-extensions

个人 Pi 扩展合集，使用 Bun workspace 管理。每个扩展都是一个独立的 Pi package，仓库根目录同时聚合所有扩展，便于整仓加载。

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

仓库发布到 Git 后，也可以使用 Pi 支持的 Git package 地址安装。
