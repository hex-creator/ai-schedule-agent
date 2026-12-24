import { ScheduleStore } from "@schedule/agent-core/schedule"
import assert from "node:assert/strict"
import type Anthropic from "@anthropic-ai/sdk"
import { test } from "node:test"
import { reply } from "../packages/agent-core/src/agent.ts"
import { agentPrompt } from "../packages/agent-core/src/prompts.ts"
import { ConfigurationError, ModelOutputLimitError, ModelRequestError, ModelResponseError, RequestLimitError, ToolCallError } from "../packages/agent-core/src/errors.ts"
import { lastToolResults, parseTurnRequest } from "./model-request.ts"

test("同轮查询多条日程时按调用顺序直接返回匹配结果和未找到提示", async (t): Promise<void> => {
  t.mock.property(process, "env", {
    ...process.env,
    ANTHROPIC_MODEL: "gpt-6-sol",
    ANTHROPIC_AUTH_TOKEN: "test-token"
  })

  const question = { role: "user", content: "查询编号 1 和 99 的日程" } as const
  const call = { type: "tool_use", id: "query-call-1", name: "query_schedules", input: { id: 1 } }
  const missing = { ...call, id: "query-call-2", input: { id: 99 } }

  const fetchModel = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    const { messages, tools, system } = parseTurnRequest(init.body)
    assert.ok(system.startsWith(agentPrompt))
    assert.ok(tools?.some((tool): boolean => tool.name === call.name))
    assert.ok(tools?.some((tool): boolean => tool.name === "plan_and_execute"))
    assert.ok(!tools?.some((tool): boolean => tool.name === "create_plan"))
    if (messages.length > 1) {
      const results = lastToolResults(messages)
      assert.deepEqual(results.map((item): string => item.tool_use_id), [call.id, missing.id])
      return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: results.map((item): string => item.content).join("\n\n") }] })
    }
    assert.deepEqual(messages, [question])
    return Response.json({ stop_reason: "tool_use", content: [call, missing] })
  })

  const store = new ScheduleStore(":memory:")
  t.after((): void => store.close())
  store.create({ date: "2026-12-10", location: "杭州", people: "小李", purpose: "培训" })
  assert.equal(await reply([question], undefined, undefined, store), "#1 · 2026-12-10 · 杭州 · 小李 · 培训\n\n未找到匹配的日程。")
  assert.equal(fetchModel.mock.callCount(), 2)
})

test("计划工具或普通查询收到 max_tokens 时停止，不执行截断的工具调用", async (t): Promise<void> => {
  t.mock.property(process, "env", {
    ...process.env,
    ANTHROPIC_MODEL: "gpt-6-sol",
    ANTHROPIC_AUTH_TOKEN: "test-token"
  })

  const truncated = (name: string): Response => Response.json({
    stop_reason: "max_tokens",
    content: [{ type: "tool_use", id: "incomplete", name, input: {} }]
  })
  const responses = [truncated("plan_and_execute"), truncated("query_schedules")]
  const fetchModel = t.mock.method(globalThis, "fetch", async (): Promise<Response> => responses.shift()!)
  const request = (): Promise<string> => reply([{ role: "user", content: "今天有什么安排？" }])

  await assert.rejects(request(), ModelOutputLimitError)
  assert.equal(fetchModel.mock.callCount(), 1)
  await assert.rejects(request(), ModelOutputLimitError)
  assert.equal(fetchModel.mock.callCount(), 2)
})

test("拒绝错误工具、重复调用和停止原因冲突", async (t): Promise<void> => {
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const call = { type: "tool_use", id: "entry", name: "plan_and_execute", input: { goal: "分项查询" } }
  const invalidResponses = [
    { stop_reason: "tool_use", content: [{ ...call, id: "" }] },
    { stop_reason: "tool_use", content: [{ ...call, name: "unknown" }] },
    { stop_reason: "tool_use", content: [{ ...call, name: "create_plan" }] },
    { stop_reason: "tool_use", content: [call, { ...call, id: "second" }] },
    { stop_reason: "end_turn", content: [call, { type: "text", text: "完成" }] }
  ]
  let index = 0
  const fetchModel = t.mock.method(globalThis, "fetch", async (): Promise<Response> => Response.json(invalidResponses[index++]))
  for (const [i] of invalidResponses.entries()) {
    await assert.rejects(reply([{ role: "user", content: "查一下第 3 条" }]), ToolCallError)
    assert.equal(fetchModel.mock.callCount(), i + 1)
  }
})

test("普通查询最多调用模型 10 次", async (t): Promise<void> => {
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const tools: string[] = []
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    const request = parseTurnRequest(init.body)
    const name = request.tools?.[0].name
    assert.ok(name)
    tools.push(name)
    return Response.json({
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: String(tools.length), name, input: { id: -1 } }]
    })
  })
  await assert.rejects(reply([{ role: "user", content: "查一下第 3 条" }]), RequestLimitError)
  assert.deepEqual(tools, Array<string>(10).fill("query_schedules"))
})

test("缺少配置时抛出配置异常，并提供固定错误码", async (t): Promise<void> => {
  t.mock.property(process, "env", {})
  await assert.rejects(reply([{ role: "user", content: "你好" }]), (error: unknown): boolean => {
    assert.ok(error instanceof ConfigurationError)
    assert.equal(error.name, "ConfigurationError")
    assert.equal(error.code, "CONFIGURATION_ERROR")
    return true
  })
})

test("区分模型请求失败、响应格式错误和无效工具调用", async (t): Promise<void> => {
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const request = (): Promise<string> => reply([{ role: "user", content: "查询日程" }])
  const responses = [
    Response.json({ error: { message: "服务端内部信息" } }, { status: 503 }),
    Response.json({ content: [] }),
    Response.json({ stop_reason: "tool_use", content: [] })
  ]
  t.mock.method(globalThis, "fetch", async (): Promise<Response> => responses.shift()!)
  await assert.rejects(request(), (error: unknown): boolean => {
    assert.ok(error instanceof ModelRequestError)
    assert.ok(error.cause instanceof Error)
    assert.match(error.message, /503/)
    assert.doesNotMatch(error.message, /服务端内部信息/)
    return true
  })
  await assert.rejects(request(), ModelResponseError)
  await assert.rejects(request(), ToolCallError)
})

test("reply 为无效参数返回工具错误，并在模型改用空对象后读取日程", async (t): Promise<void> => {
  t.mock.property(process, "env", {
    ...process.env,
    ANTHROPIC_MODEL: "gpt-6-sol",
    ANTHROPIC_AUTH_TOKEN: "test-token"
  })

  const tool = { type: "tool_use", name: "query_schedules" } as const
  const invalidInputs = [
    { region: "城东" }, { id: "3" }, { id: 0 }, { id: 1.5 },
    [], null, "", 0, false, undefined
  ]
  const invalidCalls = invalidInputs.map((input, index): Anthropic.ToolUseBlockParam => ({
    ...tool, id: `invalid-${index}`, input
  }))
  const retry = { ...tool, id: "retry", input: {} }

  const fetchModel = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    const { messages } = parseTurnRequest(init.body)
    if (messages.length === 1) {
      return Response.json({ stop_reason: "tool_use", content: invalidCalls })
    }

    const results = lastToolResults(messages)
    if (messages.length === 5) return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: results[0].content }] })
    assert.equal(messages.length, 3)
    assert.deepEqual(results, invalidCalls.map((call): Anthropic.ToolResultBlockParam => ({
      type: "tool_result",
      tool_use_id: call.id,
      is_error: true,
      content: JSON.stringify({ code: "INVALID_SCHEDULE", message: "请核对日期和筛选条件，查询全部时传入 {}。" })
    })))
    return Response.json({ stop_reason: "tool_use", content: [retry] })
  })

  const answer = await reply([{ role: "user", content: "给我全部日程" }])
  assert.equal(answer, "未找到匹配的日程。")
  assert.equal(fetchModel.mock.callCount(), 3)
})
