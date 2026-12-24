# 统一 Agent Loop

运行 `npm run server` 后，在另一终端运行 `npm start` 并输入问题。模型根据用户原话、会话历史和当前可用工具决定下一步。程序没有单独的意图分类请求。

| 用户输入 | 预期行为 |
| --- | --- |
| 你能帮我做什么？ | 模型直接流式回答 |
| 明天有什么安排？ | 调用 `query_schedules`，直接展示日程或未找到提示 |
| 分别查询今天和明天的日程并汇总 | 调用 `plan_and_execute`，展示计划和进度，最后流式汇总 |
| 帮我添加日程 | 调用 `create_schedule`，按需追问 |

## 主循环

1. `packages/agent-core/src/agent.ts` 的 `reply(messages, output, session, schedules)` 校验历史。管道模式先处理待确认的删除请求。
2. `packages/agent-core/src/agent-input.ts` 根据会话状态、交互能力和本轮执行进度组装系统提示词和工具。主循环使用 `tool_choice: auto` 让模型自行选择。首次请求携带可用工具的定义，这些内容计入输入用量。
3. 收到 `end_turn` 时，程序返回文本。收到 `tool_use` 时，程序先核对调用编号、工具范围和调用数量。只有日程查询允许一次返回多个调用。程序不执行截断的调用。
4. 普通日程查询和成功的写入操作直接显示工具结果。多条查询先整批校验，再按调用顺序输出。分项查询和综合分析交给计划工具。追问答复和可修正的错误通过 `tool_result` 返回主循环，保留对应的 `tool_use_id`。删除需要用户确认。
5. 每轮主循环最多请求模型 10 次。计划执行使用独立额度。可通过[用量日志](logging.md)查看各阶段的实际请求数。

## 日程工具

- `create_schedule` 要求提供 `date` 和 `purpose`。`location`、`people` 和 `time` 可省略。日期用 YYYY-MM-DD。时刻用 HH:mm 或早上、中午、下午、晚上。人物用字符串表示。
- `query_schedules` 接收可选的编号 `id`、日期、时刻、地点、人物和事由。日期范围 `from` 和 `to` 包含边界。`time` 按原值匹配。用 `fromTime` 和 `toTime` 筛选每天的具体时刻，包含边界，不推算仅有日期或时段的日程。地点、人物和事由按子串匹配。所有条件同时生效。空对象查询全部。
- `update_schedule` 用 `filter` 指定原日程，用 `change` 指定变更字段。将 `time`、`location` 或 `people` 设为 null 可清除对应字段。
- `delete_schedule` 直接接收筛选条件。用户确认后，程序核对编号和版本再删除。

修改和删除都要求至少一个筛选条件。匹配多条时，工具返回候选日程，助手请用户选择一条。取消追问不写入数据库。清空对话不删除已保存日程。

## 计划工具

`packages/agent-core/src/tools/plan-and-execute.ts` 导出 `planAndExecuteTool`。模型看到的名称是 `plan_and_execute`。示例参数如下。

```json
{ "goal": "分别查今天和明天的日程，再汇总安排" }
```

程序用 Ajv 校验目标，再将用户原话、本轮补充信息和目标交给 `packages/agent-core/src/plan-runner.ts`。规划模型只能调用 `create_plan`。程序校验计划后按依赖执行日程查询和分析任务。计划不能修改日程，也不能再次调用计划工具。

最终回答直接返回给用户。主循环不再请求模型改写结果。计划的生成、分析和最终回答分别记入 `planner`、`analysis` 和 `final`。
