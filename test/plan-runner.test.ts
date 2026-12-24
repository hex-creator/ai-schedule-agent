import assert from "node:assert/strict"
import { test, type Mock, type TestContext } from "node:test"
import { reply } from "../packages/agent-core/src/agent.ts"
import { ContextManager, type Message } from "../packages/agent-core/src/context-manager.ts"
import { LogSession } from "../packages/agent-core/src/logging/session.ts"
import { analysisPrompt, finalPrompt, plannerPrompt, agentPrompt } from "../packages/agent-core/src/prompts.ts"
import { lastToolResults, parseAnalysis, parseRequest, parseTaskResults, planToolResponse, type ModelRequest } from "./model-request.ts"

const messages = [{ role: "user" as const, content: "查第 3 条，分析并汇总。" }]
function longConversation(): Message[] {
  const context = new ContextManager()
  for (let i = 1; i <= 12; i++) context.rememberTurn(`历史问题 ${i}`, `历史回答 ${i}`)
  return context.buildMessages(messages[0].content)
}

const query = {
  id: "read", type: "tool", tool: "query_schedules", input: { id: 3 },
  description: "查询第 3 条", dependsOn: []
}
const analysis = {
  id: "analyze", type: "llm", instruction: "提取时间", description: "分析", dependsOn: ["read"]
}

function plannerHistory(messages: Message[]): Message[] {
  const content = JSON.stringify({ user_message: messages.at(-1)?.content, goal: "分项查询日程并分析", supplements: [] })
  return [...messages.slice(0, -1), { role: "user", content }]
}

function planResponse(tasks: unknown[], reason = "tool_use"): Response {
  const input = { goal: "汇总", tasks }
  const call = { type: "tool_use", name: "create_plan", id: "plan-1", input }
  return Response.json({ stop_reason: reason, content: [call] })
}

function answer(text: string, reason = "end_turn"): Response {
  return Response.json({ stop_reason: reason, content: [{ type: "text", text }] })
}

function mockModel(t: TestContext, respond: (request: ModelRequest, n: number) => Response): Mock<typeof fetch> {
  t.mock.property(process, "env", { ...process.env, ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  let count = 0
  const fetchModel: typeof fetch = async (_url, init): Promise<Response> =>
    respond(parseRequest(init?.body), ++count)
  return t.mock.method(globalThis, "fetch", fetchModel)
}

test("自动规划后只给分析任务传前置结果，分析和最终回答截断时分别重试", async (t): Promise<void> => {
  const history = longConversation()
  const expected = structuredClone(history)
  const fetchModel = mockModel(t, (request, n): Response => {
    if (n === 1) {
      assert.deepEqual(request.messages, expected)
      assert.ok(request.system.startsWith(agentPrompt))
      assert.ok(request.tools?.some((tool): boolean => tool.name === "plan_and_execute"))
      assert.equal(request.tool_choice?.type, "auto")
      return planToolResponse()
    }
    if (n === 2) {
      assert.ok(request.system.startsWith(plannerPrompt + "\n\n<system-reminder>"))
      assert.deepEqual(request.messages, plannerHistory(expected))
      assert.deepEqual(request.tools?.map((tool): string => tool.name), ["create_plan"])
      assert.equal(request.tool_choice?.name, "create_plan")
      return planResponse([query, analysis])
    }
    if (n === 11) {
      assert.equal(lastToolResults(request.messages)[0].tool_use_id, "delegate")
      return answer(lastToolResults(request.messages)[0].content)
    }
    assert.equal(request.tools, undefined)
    if (n <= 6) {
      assert.ok(request.system.startsWith(analysisPrompt + "\n\n<system-reminder>"))
      assert.equal(request.messages.length, 1)
      assert.doesNotMatch(JSON.stringify(request.messages), /历史问题|历史回答/)
      const context = parseAnalysis(request.messages[0].content)
      assert.equal(context.instruction, "提取时间")
      assert.match(context.inputs[0].result, /^未找到匹配的日程/)
      return n === 6 ? answer("没有记录") : answer("截断", "max_tokens")
    }
    assert.ok(request.system.startsWith(finalPrompt + "\n\n<system-reminder>"))
    assert.equal(request.messages.length, expected.length + 2)
    assert.deepEqual(request.messages.slice(0, expected.length), plannerHistory(expected))
    const result = lastToolResults(request.messages)[0]
    assert.equal(result.tool_use_id, "plan-1")
    assert.equal(parseTaskResults(result.content)[1].result, "没有记录")
    return n === 10 ? answer("未找到日程。") : answer("部分", "max_tokens")
  })
  const events: Record<string, unknown>[] = []
  const session = new LogSession((_, fields): void => { events.push(fields) })
  assert.equal(await reply(history, undefined, session), "未找到日程。")
  assert.equal(fetchModel.mock.callCount(), 11)
  assert.equal(events.filter((row): boolean => row.event === "api.response" && row.status === "truncated").length, 6)
  assert.partialDeepStrictEqual(events.at(-1), {
    event: "usage.turn", status: "success",
    contextBudget: { totalTurns: 12, summarizedTurns: 0, compactions: [] },
    stages: {
      agent_loop: { requests: 2 }, planner: { requests: 1 },
      analysis: { requests: 4, retries: 3 }, final: { requests: 4, retries: 3 }
    },
    turn: { requests: 11, retries: 6, incompleteRequests: 11 }
  })
})

test("工具名错误时反馈当前值和正确名称，只执行修正后通过校验的计划", async (t): Promise<void> => {
  const history = longConversation()
  const expected = structuredClone(history)
  const fetchModel = mockModel(t, (request, count): Response => {
    if (count === 1) return planToolResponse()
    if (count === 5) return answer(lastToolResults(request.messages)[0].content)
    const n = count - 1
    assert.deepEqual(request.messages.slice(0, expected.length), plannerHistory(expected))
    assert.equal(request.messages.length, expected.length + (n === 1 ? 0 : 2))
    if (n === 1) return planResponse([{ ...query, tool: "querySchedules" }])
    if (n === 2) {
      const feedback = lastToolResults(request.messages)[0]
      assert.equal(feedback.is_error, true)
      assert.equal(feedback.tool_use_id, "plan-1")
      assert.match(feedback.content, /第 1 个任务的 tool 必须为 "query_schedules"/)
      assert.match(feedback.content, /querySchedules/)
      assert.match(feedback.content, /create_plan 提交完整计划/)
      assert.doesNotMatch(feedback.content, /instruction|oneOf/)
      return planResponse([query])
    }
    const results = parseTaskResults(lastToolResults(request.messages)[0].content)
    assert.equal(results.length, 1)
    assert.match(results[0].result, /^未找到匹配的日程/)
    return answer("已查询第 3 条。")
  })
  assert.equal(await reply(history), "已查询第 3 条。")
  assert.equal(fetchModel.mock.callCount(), 5)
})

test("计划工具会反馈校验错误，重试也使用完整可用额度，允许超过普通模式的 10 次请求", async (t): Promise<void> => {
  const fetchModel = mockModel(t, (request, count): Response => {
    if (count === 1) return planToolResponse()
    const n = count - 1
    assert.equal(request.max_tokens, 128000)
    if (n <= 4) {
      assert.ok(request.system.startsWith(plannerPrompt + "\n\n<system-reminder>"))
      assert.equal(request.tool_choice?.name, "create_plan")
      if (n === 1) return planResponse([], "max_tokens")
      if (n === 2) return planResponse([analysis])
      const error = lastToolResults(request.messages)[0]
      assert.equal(error.is_error, true)
      assert.match(error.content, /不存在/)
      if (n === 3) return planResponse([analysis])
      return planResponse([query, ...Array.from({ length: 7 }, (_, id): typeof analysis => ({ ...analysis, id: String(id) }))])
    }
    if (n === 13) return answer(lastToolResults(request.messages)[0].content)
    return n === 12 ? answer("已汇总") : answer("分析结果")
  })
  assert.equal(await reply(messages), "已汇总")
  assert.equal(fetchModel.mock.callCount(), 14)
})

test("规划连续校验失败时尝试 4 次，错误交回主循环", async (t): Promise<void> => {
  const fetchModel = mockModel(t, (request, n): Response => {
    if (n === 1) return planToolResponse()
    if (n <= 5) return planResponse([query, query])
    const [result] = lastToolResults(request.messages)
    assert.equal(result.tool_use_id, "delegate")
    assert.equal(result.is_error, true)
    assert.match(result.content, /生成计划 重试 3 次后仍失败。计划中的任务 ID 重复/)
    return answer("无法生成计划。")
  })
  assert.equal(await reply(messages), "无法生成计划。")
  assert.equal(fetchModel.mock.callCount(), 6)
})

test("分析重试耗尽时标明任务，跳过计划汇总并通知主循环", async (t): Promise<void> => {
  const fetchModel = mockModel(t, (request, n): Response => {
    if (n === 1) return planToolResponse()
    if (n === 2) return planResponse([query, analysis])
    if (n <= 6) return answer("", "max_tokens")
    assert.ok(request.system.startsWith(agentPrompt))
    const [result] = lastToolResults(request.messages)
    assert.equal(result.is_error, true)
    assert.match(result.content, /任务 analyze 重试 3 次后仍失败。模型输出达到长度上限/)
    return answer("分析失败。")
  })
  assert.equal(await reply(messages), "分析失败。")
  assert.equal(fetchModel.mock.callCount(), 7)
})
