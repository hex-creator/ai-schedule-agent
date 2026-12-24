# 日程评测

使用真实模型模拟用户或给历史轨迹评分时，请参阅[日程模型裁判](judge-evaluation.md)。

评测从自然语言输入开始。每次独立运行调用 `AgentSession`，使用项目根目录 `.env` 中的真实模型。运行会消耗 API 额度。先用 `npm test` 验证评测代码，离线测试使用模拟响应。

## 运行

```sh
npm run eval:schedule -- --help
npm run eval:schedule -- --case schedule-002,schedule-010,schedule-011 --repeat 1
npm run eval:schedule
npm run eval:schedule -- --case schedule-002 --repeat 3 --concurrency 2
npm run eval:schedule -- --case schedule-002 --repeat 1 --compare eval/results/previous.json
```

最后一条命令中的路径要替换为已有报告的实际路径。每次对比都会发起新评测。默认按数据集顺序串行运行，每个案例独立运行 3 次，共 45 次。一次运行可以有多轮对话和多次 API 请求。评测器不会自动重跑失败案例。Agent 自身的请求上限与重试策略保持不变。

## 案例与用户模拟

[数据集](../eval/datasets/schedule.jsonl)每行一个 JSON 对象。`message` 是用户首句。`known` 列出已提供的字段。`answers` 指定缺项的答复。模拟用户只回答被问到的字段。重复追问已知信息或超过 5 次追问会失败。无法识别的问题转人工复核。

`seed` 用于预置日程。`followup` 用于保存后更正。`cancel` 表示用户在追问时取消。每次运行使用独立的临时数据库。

## 评分与报告

程序从另一个连接读取结果，按 `expected` 核对记录数量、日期、时刻、地点、人物和事由。地点、人物和事由可用 `aliases` 指定同义词。修改必须保留原编号。取消修改后数据应保持不变。案例可用 `conflictApproval` 指定一次预期的冲突确认。`tool` 填 `create_schedule` 或 `update_schedule`，`approved` 指定同意或取消。缺少确认、请求额外授权或调用删除工具均判为失败。

案例 014 同意添加体检，程序检查预置记录未变，并按 `expected` 检查新增日程。案例 015 取消添加，程序检查原日程未变且没有新增记录。

主指标为通过次数除以全部运行次数。首版不设总体通过率阈值。进程退出码 1 表示触发红线，2 表示配置或运行错误，130 表示用户中止。普通业务失败和待复核会进入报告。耗时按每次完整运行统计，包含模型请求与本地处理。Token 仅统计实际已知用量，并单列用量不完整的请求数。

报告写入 `eval/results/`，排除 Git 跟踪。报告记录模型名、Git 提交与工作区状态、数据集 SHA-256、追问与执行轨迹、预期、落库数据和差异。沿用项目脱敏规则，不记录请求头或完整 API 正文。自由文本中的姓名和地址仍可能保留。对比时按案例编号取交集，同时展示两份报告各自的分母。数据集版本不同时需要人工核对案例内容。单次通过不代表长期稳定性。
