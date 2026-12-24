import assert from "node:assert/strict"
import { test } from "node:test"
import { AgentLoopContext, ContextManager } from "../packages/agent-core/src/context-manager.ts"
import { queryTool } from "../packages/agent-core/src/tools/schedules.ts"

test("主会话只保留完成的问答，各会话独立，清空后不改变已构建的消息", (): void => {
  const context = new ContextManager()
  context.rememberTurn("你好", "有什么可以帮你？")
  const messages = context.buildMessages("查第 3 条")
  assert.deepEqual(new ContextManager().buildMessages("查第 3 条"), [messages[2]])
  context.clear()
  assert.deepEqual(context.buildMessages("新问题"), [{ role: "user", content: "新问题" }])
  assert.deepEqual(messages, [
    { role: "user", content: "你好" },
    { role: "assistant", content: "有什么可以帮你？" },
    { role: "user", content: "查第 3 条" }
  ])
})

test("本轮工具消息成对追加，只进入后续 Agent Loop 请求", (): void => {
  const context = new ContextManager()
  const question = "查第 3 条"
  const messages = context.buildMessages(question)
  const loop = new AgentLoopContext(messages)
  const first = loop.build()
  const calls = [{
    type: "tool_use", id: "q", name: queryTool.name, caller: { type: "direct" }, input: { id: 3 }
  }] as const
  const results = [{ type: "tool_result", tool_use_id: "q", content: "第 3 条日程" }] as const
  loop.addToolResults([...calls], [...results])
  assert.deepEqual(first, [{ role: "user", content: question }])
  assert.deepEqual(loop.build(), [
    ...messages, { role: "assistant", content: calls }, { role: "user", content: results }
  ])
  context.rememberTurn(question, "查询完成")
  assert.deepEqual(context.buildMessages("谢谢"), [
    { role: "user", content: question },
    { role: "assistant", content: "查询完成" },
    { role: "user", content: "谢谢" }
  ])
})
