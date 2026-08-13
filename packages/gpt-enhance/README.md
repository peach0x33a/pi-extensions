# pi-gpt-enhance

为 Pi 中通过 OpenAI Responses 协议调用的 GPT 模型补充 Codex 模型元数据，并启用 OpenAI 服务端上下文压缩。

扩展只匹配同时满足以下条件的模型：

- `api` 为 `openai-responses`
- 模型 ID 以 `gpt-` 或 `openai/gpt-` 开头

其他 API、Provider 和模型不会被修改。

## 安装

```bash
pi install npm:pi-gpt-enhance
```

从本仓库临时运行：

```bash
pi -e ./packages/gpt-enhance
```

## 工作方式

正常请求仍使用 Pi 内置的 OpenAI Responses 实现。服务端压缩参数遵循 [OpenAI Compaction 指南](https://developers.openai.com/api/docs/guides/compaction)，扩展只在请求边界增加以下行为：

1. 首次符合条件的请求加入 `store: true` 和 `context_management`，压缩阈值默认为上下文窗口的 90%。
2. 后端接受请求后，将该 Provider/模型标记为支持服务端压缩；若此前未确认 `previous_response_id` 能力，后续先使用增量上下文。代理明确拒绝该参数时，当前请求改用 Pi 原始 payload，缓存不支持，并停用该 Provider/模型的自动服务端压缩；否则完整本地历史会在每轮请求中重复触发同一次压缩。
3. 只有服务端压缩和响应链 continuation 均可用时，扩展才会取消 Pi 的本地对话压缩；已缓存 `previous_response_id: unsupported` 的 Provider 会直接使用 Pi 原生请求与本地压缩。
4. 当服务端实际返回 `compaction`/`compaction_summary` 时，扩展会针对该 compaction item 只显示一次 TUI warning，并在下一次 Pi 压缩生命周期写入一个服务端压缩标记，避免 Pi 反复以旧 token 计数触发压缩。
5. 若后端拒绝增强请求或发生可恢复的网络失败，扩展会在同一次调用中使用原始无压缩 payload 重试；重试成功后恢复 Pi 本地压缩。
6. 切换模型、会话、分支或退出时清理响应链状态，避免跨 Provider 污染；用户中断响应或遇到 `terminated`、过载、502/503/504 等可重试错误时保留最近一个已完成的 Responses 链，恢复会话时跳过 `error`/`aborted` 响应，避免恢复后把旧会话全文重复发送。

## 命令

```text
/gpt-enhance status
/gpt-enhance fast
/gpt-enhance compact
/gpt-enhance update
```

`/gpt-enhance fast` 按当前 `provider + api + model id + baseUrl` 切换 Fast mode。状态保存在独立的 `~/.pi/agent/gpt-enhance-preferences.json`，不会改写 `gpt-enhance.json` 或能力缓存文件；文件缺失或无效时按关闭处理。可通过 `PI_GPT_ENHANCE_PREFERENCES_FILE` 指定测试路径。Fast mode 与 `compression` 独立，即使关闭服务端压缩，启用 Fast 仍会在最终 OpenAI Responses 请求中发送 `service_tier: "priority"`；关闭时不会移除调用方已有的 `service_tier`。

启用 Fast 后，状态栏会通过 `ctx.ui.setStatus("gpt-enhance.fast", ...)` 显示主题化的 `FAST`，当前模型不合格或 Fast 关闭时清除。扩展不会调用 `setFooter`，因此默认 footer 以及通过 `footerData.getExtensionStatuses()` 读取扩展状态的第三方自定义 footer 都保持兼容。第三方 Provider 若响应中省略 `service_tier`，Pi 可能无法计算 priority multiplier；请求仍会携带 priority。

`/gpt-enhance` 等同于 `/gpt-enhance status`，显示当前模型的服务端压缩能力状态：

- `unknown`：尚未成功探测；Pi 本地压缩仍会运行。
- `supported`：服务端增强请求成功；Pi 本地压缩会被取消。
- `unsupported`：Provider 拒绝增强能力；Pi 本地压缩会运行。

`/gpt-enhance compact` 仅在会话空闲且当前模型合格时，直接向该 Provider 发送 `POST /responses/compact`。已有 Responses `responseId` 且能力未知或已确认支持时，先使用 `previous_response_id`；Provider 明确拒绝该参数时，命令会立即以 Pi 当前有效会话 `input` 重试，并缓存此 Provider 的结果。有效会话会应用最近的 Pi compaction 边界，只包含 compaction summary 与保留消息，不会重新发送已压缩的旧历史。已缓存为不支持时，后续手动压缩直接发送该有效 `input`，不会再发送已知会失败的参数。成功返回的 compaction response ID 只会在 Provider 支持 `previous_response_id` 时用于后续自动请求；若普通请求明确拒绝 continuation，扩展会恢复 Pi 本地压缩。手动命令本身不会生成 Pi 的本地 `[compaction]` 会话条目。

`/gpt-enhance update` 会清除当前 `provider + api + model + baseUrl` 的能力缓存，使下一次 Responses 或手动 compact 请求重新探测。它不发送额外请求，因此不会产生模型调用或意外压缩会话。

手动服务端压缩失败时，命令只显示错误，**不会**调用 Pi 本地压缩，也不会修改当前服务端响应链。Provider 未实现 `/responses/compact` 时可安全使用该命令验证支持情况。

> 启用后会设置 `store: true`，请求内容会按 OpenAI Responses 的存储策略保留在服务端。代理 Provider 是否遵循相同策略取决于该 Provider.

## Codex 元数据

元数据由独立的 `pi-codex-gpt-metadata` 目录包提供，数据来自 Codex CLI 仓库中的 `codex-rs/models-manager/models.json` 和 `ModelInfo::auto_compact_token_limit()`；本版本核对的上游提交为 [`fa5d5ae`](https://github.com/openai/codex/commit/fa5d5ae047d1891a2f816c22d9ed926a0728ba47)：

- Codex 当前目录中的 GPT 模型有效上下文窗口为 `272000`
- 模型未给出单独阈值时，Codex 使用上下文窗口的 90%，即 `244800`
- 输出上限使用 Pi/OpenAI Responses 所需的 `128000`
- 思考等级按各 Codex 模型能力注册；Pi 0.83 的 `ThinkingLevel` 最高为 `max`，因此 Sol/Terra 的 Codex `ultra` 暂时无法暴露，其余 `low`、`medium`、`high`、`xhigh`、`max` 均保留

当前提供 `gpt-5.2`、`gpt-5.4`、`gpt-5.4-mini`、`gpt-5.5`、`gpt-5.6-luna`、`gpt-5.6-sol` 和 `gpt-5.6-terra`。未知的 `gpt-*` 仍可使用压缩能力探测，但扩展不会凭空填入其元数据。

### 与 autofill-model-metadata 联动

`pi-autofill-model-metadata` 支持 `codex/<model-id>` 数据源。例如：

```jsonc
{
  "mapping": {
    "my-responses-provider": {
      "gpt-5.6-sol": "codex/gpt-5.6-sol",
    },
  },
}
```

这样会使用共享 Codex 目录，而不是 models.dev。`pi-autofill-model-metadata` 与本扩展没有互相依赖：前者注册模型元数据，本扩展注册增强请求流，Pi 会合并两部分 Provider 配置，因此安装及加载顺序不影响结果。`~/.pi/agent/models.json` 中显式设置的 `name`、`contextWindow`、`maxTokens`、`reasoning`、`input`、`cost`、`thinkingLevelMap`、`compat` 等字段仍拥有最高优先级。

## 配置

默认无需配置。全局配置位于 `~/.pi/agent/gpt-enhance.json`，项目配置位于 `.pi/gpt-enhance.json`，项目值优先：

```json
{
  "enabled": true,
  "compression": true,
  "thresholdRatio": 0.9,
  "notify": true
}
```

可选字段：

- `enabled`：完全启用或禁用扩展
- `compression`：只禁用服务端压缩，保留元数据注册
- `compactThreshold`：直接指定 token 阈值，优先于 `thresholdRatio`
- `thresholdRatio`：按模型上下文窗口计算阈值，最大限制为 0.95
- `notify`：首次跳过 Pi 压缩时显示通知

对应环境变量：

能力缓存写入 `~/.pi/agent/gpt-enhance-capabilities.json`，按 Provider、API、模型 ID 和完整 base URL 隔离，记录 Responses 和 `previous_response_id` 的支持状态及更新时间。缓存不包含 API key、请求内容或响应内容。

- `PI_GPT_ENHANCE_ENABLED`
- `PI_GPT_ENHANCE_COMPRESSION`
- `PI_GPT_ENHANCE_COMPACT_THRESHOLD`
- `PI_GPT_ENHANCE_THRESHOLD_RATIO`
- `PI_GPT_ENHANCE_NOTIFY`

## 开发验证

```bash
bun run --filter pi-gpt-enhance typecheck
bun run --filter pi-gpt-enhance test
pi -e ./packages/gpt-enhance
```

## 来源与许可

实现参考 [OpenAI Codex CLI](https://github.com/openai/codex) 的模型目录、上下文窗口、reasoning 等级和自动压缩阈值逻辑；服务端能力探测使用 OpenAI Responses 的 `context_management` 参数。仓库不包含 Codex 源码。MIT License。
