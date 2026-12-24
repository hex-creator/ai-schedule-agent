import assert from "node:assert/strict"
import { test } from "node:test"
import { reply } from "../packages/agent-core/src/agent.ts"
import { formatContextUsage } from "../apps/cli/src/context-status.ts"
import { MainContext } from "../packages/agent-core/src/compaction.ts"
import { modelLimits } from "../packages/agent-core/src/config.ts"
import { ContextBudgetError } from "../packages/agent-core/src/errors.ts"
import { LogSession } from "../packages/agent-core/src/logging/session.ts"
import { compactionPrompt, summaryRules } from "../packages/agent-core/src/prompts.ts"
import { agentInput } from "../packages/agent-core/src/agent-input.ts"
import { withSystemReminder } from "../packages/agent-core/src/system-reminder.ts"
import { estimateInput } from "../packages/agent-core/src/token-budget.ts"
import { parseRequest } from "./model-request.ts"

test("百分比保留小用量，超过容量时仍能显示实际比例", (): void => {
  assert.equal(formatContextUsage(0), "0%")
  assert.equal(formatContextUsage(0.00001), "<0.01%")
  assert.equal(formatContextUsage(0.00064), "0.06%")
  assert.equal(formatContextUsage(0.12345), "12.3%")
  assert.equal(formatContextUsage(0.85), "85%")
  assert.equal(formatContextUsage(1.1), "110%")
})

test("主请求显示压缩前后占用，空闲时只计算下轮对话所需的摘要和成功问答", async (t): Promise<void> => {
  const capacity = 12000
  t.mock.property(modelLimits, "gpt-6-sol", { contextWindow: capacity, maxOutputTokens: 8192 })
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "mock" })
  const summary = { goals: [{ turn: 1, text: "查开会" }], facts: [], corrections: [], completed: [], pending: [] }
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    const request = parseRequest(init.body)
    const text = request.system.startsWith(compactionPrompt) ? JSON.stringify(summary) : "完成"
    return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text }] })
  })
  const values: number[] = []
  const session = new LogSession()
  const turn = session.startTurn()
  const question = { role: "user", content: "继续" } as const
  const messages = [{ role: "user", content: "查开会" }, { role: "assistant", content: "文".repeat(6500) }, question] as const
  const context = new MainContext(messages, session, turn, {
    contextUsage(value): void { values.push(value) }, write(): void {}, end(): void {}
  })
  const promptInput = agentInput()
  const config = { turn, signal: new AbortController().signal, stage: "agent_loop", ...promptInput } as const
  await context.request([question], config)
  const history = [
    { role: "user", content: "以下是截至第 1 轮的历史参考资料。" },
    { role: "assistant", content: JSON.stringify(summary) }
  ] as const
  const prompt = { ...promptInput, system: withSystemReminder(promptInput.system + "\n" + summaryRules) }
  assert.deepEqual(values, [
    estimateInput(messages, { ...promptInput, system: withSystemReminder(promptInput.system) }) / capacity,
    estimateInput([...history, question], prompt) / capacity
  ])
  context.reportRetainedUsage(promptInput, "完成")
  assert.equal(values.at(-1), estimateInput([...history, question, { role: "assistant", content: "完成" }], prompt) / capacity)
})

test("超限后恢复为之前的占用，不保留失败的问题", async (t): Promise<void> => {
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "mock" })
  const values: number[] = []
  await assert.rejects(reply([{ role: "user", content: "文".repeat(700000) }], {
    contextUsage(value): void { values.push(value) }, write(): void {}, end(): void {}
  }), ContextBudgetError)
  assert.ok(values[0] > 1)
  assert.equal(values.at(-1), 0)
})
