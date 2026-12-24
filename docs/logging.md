# 查看模型调用日志和 Token 用量

在项目根目录执行 `npm run server`，再从另一终端运行 `npm start`。发送第一条消息后，Pino 会将 JSON Lines 日志写入 `logs/agent.log`。每行是一个事件。CLI 不显示常规日志。

在另一个终端跟踪日志。大写的 `-F` 可在文件轮转后继续跟踪。

```sh
tail -F logs/agent.log
```

只看本轮和会话用量时，可以使用以下命令。

```sh
grep '"event":"usage.turn"' logs/agent.log | tail -n 1
```

## 追踪一次提问

用 `sessionId` 定位会话，用 `turnId` 定位本轮提问。并行任务的日志可能交错，用 `requestId` 对应同一次请求的事件。每次重试都有独立的请求 ID，`attempt` 从 1 开始。分析任务还带有 `taskId`。

| 事件 | 记录的内容 |
| --- | --- |
| `api.request` | 阶段、模型、是否流式，以及开发环境中的请求正文 |
| `api.response` | 合并后的结果、停止原因和耗时。输出截断时状态为 `truncated` |
| `api.error` | 错误码、可用的 HTTP 状态码和耗时。开发环境同时保留已收到的内容 |
| `usage.request` | 本次请求的用量 `usage` |
| `usage.turn` | 各阶段 `stages`、本轮 `turn` 和会话累计 `session`。此行涵盖多个请求，`requestId` 为 `null` |

`stages` 只列出本轮实际调用模型的阶段。它们包括 `compaction`、`agent_loop`、`planner`、`analysis` 和 `final`。直接回答和选择工具都计入 `agent_loop`。本地读文件不产生模型用量。请求耗时包含流式输出回调的处理时间。

## 查看上下文预算和压缩结果

在 CLI 中单独输入 `/compact`，可以在达到自动压缩阈值前立即压缩历史。命令将尚未压缩的全部完整问答合并到已有摘要中。它保留会话内的原始问答。命令和状态提示不会进入对话。没有新问答时不会请求模型。

成功后，终端显示本次压缩的轮数和压缩前后的预计 Token 数。短对话生成的结构化摘要可能比原文更长。只有摘要能减少预计用量时才会保存。压缩失败或按下 Ctrl+C 时，原有上下文保持不变。手动压缩记录的 `contextBudget.compactions[].stage` 为 `manual`，接口用量计入 `stages.compaction`。

交互式终端右下角显示主 Agent 的预计上下文占用率。百分比等于预计输入 Token 数除以模型上下文容量。每次主请求开始和历史压缩完成时都会更新。回答结束后，按下一轮主循环需要的系统提示词、工具定义、摘要和保留问答重新计算。本轮临时工具结果不再计入。新会话和执行 `/clear` 后显示 `0%`。

查看最近一轮的预算、压缩记录和压缩用量。未发起压缩请求时，`compaction` 为 `null`。

```sh
jq -n 'last(inputs | select(.event == "usage.turn" and .contextBudget != null) | {contextBudget, compaction: .stages.compaction})' logs/agent.log
```

在 [packages/agent-core/src/config.ts](../packages/agent-core/src/config.ts) 中按模型设置上下文容量和最大输出。使用兼容接口时，按实际支持的值调低配置。新模型需要显式配置。下表按项目中 `gpt-6-sol` 的 1,050,000 Token 容量计算。

| 字段 | 默认值 | 作用 |
| --- | ---: | --- |
| `triggerTokens` | 892,500 | 每轮首次请求达到 85% 时，尝试压缩最早的完整问答 |
| `targetTokens` | 525,000 | 压缩后尽量降至 50% 以内 |
| `hardLimitTokens` | 997,500 | 每次请求的预计输入和最大输出合计最多占容量的 95% |

所有阶段在发送请求前按实际组装的内容估算输入。输出上限 `outputLimitTokens` 取模型最大输出与「硬上限减去预计输入」中的较小值。程序将该值传给 SDK 的 `max_tokens`。压缩、工具调用和重试后都会重新计算。按默认配置，预计输入 4,616 Token 时最多可输出 128,000 Token。预计输入 900,000 Token 时最多可输出 97,500 Token。

每次请求至少需要 1 个输出 Token，因此输入上限 `inputLimitTokens` 比硬上限少 1。若本轮工具结果使输入超限，主流程会先尝试压缩剩余历史。保留当前问题、工具调用和对应结果。若仍超限，停止发送并提示缩小范围。`blocked` 记录被拦截的阶段、预计输入和可用上限。

`totalTurns` 是本轮提问前的完整问答轮数。`summarizedTurns` 是当前摘要已覆盖的轮数。`compactions` 按时间记录触发阶段、压缩前后的预计输入 `beforeTokens` 和 `afterTokens`、新增压缩轮数 `compressedTurns`。失败时还记录 `failureCode`。

手动和自动压缩都通过 `output_config.format` 指定 JSON Schema。旧摘要和新增的完整问答按需分批发送。收到响应后，Ajv 用同一份 Schema 校验摘要。程序还会检查来源轮次和预计节省的 Token 数。

请求异常、摘要格式错误或输出截断时，最多重试 3 次。来源无效或摘要未减少预计输入时，仍沿用原有重试策略。重试耗尽后保留旧摘要和未压缩原文。手动压缩会报告失败，自动压缩在输入未超限时继续回答。

在开发环境中，可用以下命令查看最近一次压缩请求的格式约束。

```sh
jq -n 'last(inputs | select(.event == "api.request" and .stage == "compaction") | .body.output_config.format)' logs/agent.log
```

Agent Loop、Planner 和 Final 共用摘要和近期原文。Analysis 只接收任务目标、指令和直接依赖结果。完整问答和摘要保留在会话内存中。执行 `/clear` 或退出后不再复用。开发环境的日志仍按下方策略保留。

### 对照估算值和接口用量

```sh
jq 'select(.event == "usage.request") | {stage, requestId, estimatedInputTokens, inputLimitTokens, outputLimitTokens, reportedInputTokens: .usage.totalInputTokens, reportedOutputTokens: .usage.outputTokens}' logs/agent.log
```

本地估算包含系统提示词、工具定义、工具选择、结构化输出配置、消息和工具结果。每 4 个 ASCII 字符计 1 Token，每个非 ASCII 字符计 1.5 Token，每条消息增加 5 Token。每张图片计 3,000 Token，每份 PDF 计 25,800 Token。估算值可能与接口计数不同。用量汇总只使用接口上报值。

## 读懂用量

- `totalInputTokens` 等于普通输入 `inputTokens`、缓存写入 `cacheWriteTokens` 和缓存读取 `cacheReadTokens` 之和。
- `totalTokens` 等于总输入加 `outputTokens`。流式增量中的累计值只取最后一次上报的值。
- `requests` 包含重试，`retries` 是其中的重试次数。截断后发起的新请求会另计用量。
- 缺失的字段为 `null`，实际为零的字段为 `0`。缺少任一计数或响应中断时，`complete` 为 `false`，`totalTokens` 为 `null`。通过 `knownTokens` 查看已知用量，通过 `incompleteRequests` 查看统计不完整的请求数。合计中的各分项只累加已上报的值。
- `/clear` 清空历史并开启新会话，累计量从头计算。已写入的日志按原策略保留。

## 数据保护与保留期限

本地开发默认写入脱敏后的正文。日志会遮盖常见凭证、手机号、邮箱、身份证号和银行卡号。自由文本中的姓名、地址和特殊格式的敏感值仍可能保留。分享日志前请先复核。

使用 `NODE_ENV=production npm run server` 关闭文件中的请求和响应正文。不要在生产环境为服务端开启 `DEBUG_PLAN=1`，该选项会把校验失败的原始计划打印到终端。运行 `npm test` 时默认关闭项目日志，日志测试使用临时目录。

目录权限为 `0700`，文件权限为 `0600`。按 UTC 日期和 20 MiB 大小轮转，单条记录保持完整。每日首次写入时清理超过 7 天的归档。CLI 停止期间不会后台清理。写入失败时静默继续对话。日志目录已排除 Git 跟踪。
