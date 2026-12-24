import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { compactHistory, reply } from "../packages/agent-core/src/agent.ts"
import { modelLimits } from "../packages/agent-core/src/config.ts"
import { ContextManager } from "../packages/agent-core/src/context-manager.ts"
import { ContextBudgetError, ContextValidationError, RetryExhaustedError } from "../packages/agent-core/src/errors.ts"
import { LogSession } from "../packages/agent-core/src/logging/session.ts"
import { compactionPrompt } from "../packages/agent-core/src/prompts.ts"
import { summarySchema } from "../packages/agent-core/src/summary.ts"
import { estimateText } from "../packages/agent-core/src/token-budget.ts"
import { parseRequest, planToolResponse, type ModelRequest } from "./model-request.ts"

const summary = { goals: [], facts: [{ turn: 1, text: "开会一次" }], corrections: [], completed: [], pending: [] }
const outputConfig = { format: { type: "json_schema", schema: summarySchema } }
const usage = { input_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 10 }

function answer(text: string, stop_reason = "end_turn"): Response {
  return Response.json({ stop_reason, content: [{ type: "text", text }], usage })
}

function history(size: number, turns = 6): ContextManager {
  const context = new ContextManager()
  for (let i = 1; i <= turns; i++) context.rememberTurn(`旧问题${i}`, "文".repeat(size))
  return context
}

function setup(
  t: TestContext,
  respond?: (request: ModelRequest, n: number) => Response,
  limits = { contextWindow: 12000, maxOutputTokens: 8192 }
): {
  session: LogSession
  requests: ModelRequest[]
  events: Record<string, unknown>[]
} {
  t.mock.property(modelLimits, "gpt-6-sol", limits)
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "mock" })
  const events: Record<string, unknown>[] = []
  const session = new LogSession((_, fields): void => { events.push(fields) })
  const requests: ModelRequest[] = []
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    const request = parseRequest(init.body)
    requests.push(request)
    if (respond) return respond(request, requests.length)
    return answer(request.system.startsWith(compactionPrompt) ? JSON.stringify(summary) : "完成")
  })
  return { session, requests, events }
}

test("手动压缩在请求异常、格式错误和截断后使用相同的 Schema 重试，第四次成功", async (t): Promise<void> => {
  const { session, requests, events } = setup(t, (_, n): Response => {
    if (n === 1) return Response.json({ error: { message: "服务暂不可用" } }, { status: 503 })
    if (n === 2) return answer(JSON.stringify({ ...summary, pending: "错误类型" }))
    if (n === 3) return answer(JSON.stringify(summary), "max_tokens")
    return answer(JSON.stringify(summary))
  })
  const result = await compactHistory(history(500, 1).buildMessages(), undefined, session)
  assert.equal(result?.compressedTurns, 1)
  assert.equal(requests.length, 4)
  for (const request of requests) assert.deepEqual(request.output_config, outputConfig)
  assert.partialDeepStrictEqual(events.at(-1), {
    status: "success", stages: { compaction: { requests: 4, retries: 3 } }
  })
})

test("手动压缩跳过阈值，复用摘要并仅处理新问答，更新用量和日志", async (t): Promise<void> => {
  const { session, requests, events } = setup(t)
  const context = history(400, 2)
  const original = context.buildMessages()
  const fractions: number[] = []
  const output = { contextUsage(value: number): void { fractions.push(value) } }
  const result = await compactHistory(original, output, session)
  assert.ok(result)
  assert.equal(result.compressedTurns, 2)
  assert.ok(result.beforeTokens < 6000 && result.afterTokens < result.beforeTokens)
  assert.deepEqual(fractions, [result.afterTokens / 12000])
  assert.deepEqual(context.buildMessages(), original)
  assert.partialDeepStrictEqual(events.at(-1), {
    status: "success", contextBudget: { totalTurns: 2, summarizedTurns: 2, compactions: [{ stage: "manual" }] },
    stages: { compaction: { requests: 1, totalTokens: 60 } }, session: { requests: 1 }
  })
  assert.equal(await compactHistory(original, output, session), undefined)
  assert.equal(requests.length, 1)
  context.rememberTurn("新问题", "补".repeat(300))
  await compactHistory(context.buildMessages(), output, session)
  assert.equal(requests.length, 2)
  assert.ok(requests.every((request): boolean => request.system.startsWith(compactionPrompt)))
  const content = requests[1].messages[0].content
  assert.ok(typeof content === "string" && content.includes(JSON.stringify(summary)))
  assert.match(content, /新问题/)
  assert.doesNotMatch(content, /旧问题/)
  await reply(context.buildMessages("继续"), undefined, session)
  assert.equal(requests[2].messages.length, 3)
  assert.equal(requests[2].messages[1].content, JSON.stringify(summary))
  assert.equal(requests[2].messages[2].content, "继续")
})

test("手动压缩多批次失败时回滚并报告失败，下一次提问仍可读取原始历史", async (t): Promise<void> => {
  const limits = { contextWindow: 12000, maxOutputTokens: 8192 }
  const { session, requests, events } = setup(t, (request, n): Response => {
    if (!request.system.startsWith(compactionPrompt)) return answer("完成")
    return answer(n === 1 ? JSON.stringify(summary) : "{}")
  }, limits)
  const context = history(1090)
  await assert.rejects(compactHistory(context.buildMessages(), undefined, session), RetryExhaustedError)
  assert.equal(requests.length, 5)
  assert.partialDeepStrictEqual(events.at(-1), {
    status: "failed", contextBudget: { summarizedTurns: 0, compactions: [{ stage: "manual", failureCode: "INVALID_CONTEXT_SUMMARY" }] },
    stages: { compaction: { requests: 5, retries: 3 } }
  })
  limits.contextWindow = 18000
  const followup = context.buildMessages("继续")
  await reply(followup, undefined, session)
  assert.deepEqual(requests.at(-1)?.messages, followup)
})

test("手动压缩拒绝不完整问答，用户中止时不重试，记录中止状态", async (t): Promise<void> => {
  const controller = new AbortController()
  const { session, requests, events } = setup(t, (): Response => {
    controller.abort()
    return answer(JSON.stringify(summary))
  })
  const context = history(400, 1)
  await assert.rejects(compactHistory(context.buildMessages("未回答"), undefined, session), ContextValidationError)
  assert.equal(requests.length, 0)
  await assert.rejects(compactHistory(context.buildMessages(), { signal: controller.signal }, session), { name: "AbortError" })
  assert.equal(requests.length, 1)
  assert.partialDeepStrictEqual(events.at(-1), { status: "aborted", contextBudget: { summarizedTurns: 0 } })
})

test("按输入估算触发压缩，动态预留摘要输出，旧摘要复用且只增量提交新移出的问答", async (t): Promise<void> => {
  const { session, requests, events } = setup(t)
  const context = history(1460, 4)
  const full = context.buildMessages("继续")
  await reply(full, undefined, session)
  assert.equal(requests.length, 2)
  const [compact, agent] = requests
  assert.ok(compact.system.startsWith(compactionPrompt + "\n\n<system-reminder>"))
  assert.deepEqual(compact.output_config, outputConfig)
  assert.equal(agent.output_config, undefined)
  const payload = compact.messages[0].content
  assert.ok(typeof payload === "string")
  assert.equal(events[0].estimatedInputTokens,
    estimateText(compact.system) + estimateText(JSON.stringify(outputConfig)) + 5 + estimateText(payload))
  assert.equal(compact.tools, undefined)
  assert.equal(compact.stream, undefined)
  assert.match(JSON.stringify(compact.messages), /旧问题1/)
  assert.doesNotMatch(JSON.stringify(compact.messages), /旧问题4|继续/)
  assert.ok(compact.max_tokens > 2048)
  assert.equal(events[0].estimatedInputTokens, 11400 - compact.max_tokens)
  assert.equal(agent.messages[1].content, JSON.stringify(summary))
  assert.deepEqual(agent.messages.slice(2), full.slice(6))
  assert.deepEqual(context.buildMessages("继续"), full)
  assert.partialDeepStrictEqual(events.at(-1), {
    contextBudget: {
      triggerTokens: 10200, targetTokens: 6000, hardLimitTokens: 11400, summarizedTurns: 3,
      compactions: [{ stage: "agent_loop", compressedTurns: 3, afterTokens: events[3].estimatedInputTokens }]
    },
    stages: { compaction: { requests: 1, totalTokens: 60 } }, turn: { requests: 2, totalTokens: 120 }
  })
  context.rememberTurn("继续", "完成")
  await reply(context.buildMessages("最新问题"), undefined, session)
  assert.equal(requests.length, 3)
  assert.equal(requests[2].messages[1].content, JSON.stringify(summary))
  for (let i = 1; i <= 3; i++) context.rememberTurn(`新问题${i}`, "文".repeat(1450))
  await reply(context.buildMessages("再次追问"), undefined, session)
  assert.ok(requests[3].system.startsWith(compactionPrompt + "\n\n<system-reminder>"))
  const content = requests[3].messages[0].content
  assert.ok(typeof content === "string")
  assert.ok(content.includes(JSON.stringify(summary)))
  assert.match(content, /旧问题4/)
  assert.doesNotMatch(content, /旧问题1|旧问题2|旧问题3|再次追问/)
  context.clear()
  await reply(context.buildMessages("你好"), undefined, session)
  assert.deepEqual(requests.at(-1)?.messages, [{ role: "user", content: "你好" }])
})

test("大段历史按完整问答分批压缩，所有批次都在预算内", async (t): Promise<void> => {
  const { session, requests, events } = setup(t)
  const messages = history(1200, 18).buildMessages("现在呢")
  await reply(messages, undefined, session)
  const batches = requests.filter((r): boolean => r.system.startsWith(compactionPrompt))
  assert.ok(batches.length > 1)
  const raw = JSON.stringify(batches.map((batch): unknown => batch.messages))
  const kept = JSON.stringify(requests.at(-1)?.messages)
  for (let i = 1; i <= 18; i++) {
    assert.equal((raw + kept).match(new RegExp(`旧问题${i}(?![0-9])`, "g"))?.length, 1)
  }
  for (const event of events.filter((entry): boolean => entry.event === "api.request")) {
    assert.ok(Number(event.estimatedInputTokens) <= Number(event.inputLimitTokens))
  }
})

test("摘要截断、非法 JSON、无效来源和未缩短都重试，失败后仍可发送预算内原文", async (t): Promise<void> => {
  const { session, requests, events } = setup(t, (_, n): Response => {
    if (n === 1) return answer("截断", "max_tokens")
    if (n === 2) return answer("bad")
    if (n === 3) return answer(JSON.stringify({ ...summary, facts: [{ turn: 20, text: "错误" }] }))
    if (n === 4) return answer(JSON.stringify({ ...summary, facts: [{ turn: 1, text: "文".repeat(4500) }] }))
    return answer("完成")
  })
  const messages = history(1460, 4).buildMessages("继续")
  assert.equal(await reply(messages, undefined, session), "完成")
  assert.equal(requests.length, 5)
  assert.deepEqual(requests[4].messages, messages)
  assert.partialDeepStrictEqual(events.at(-1), {
    contextBudget: { summarizedTurns: 0, compactions: [{ failureCode: "INVALID_CONTEXT_SUMMARY", compressedTurns: 0 }] },
    stages: { compaction: { requests: 4, retries: 3 } }
  })
})

test("摘要失败且原文超过硬上限时阻止主请求，不推进摘要进度", async (t): Promise<void> => {
  const { session, requests, events } = setup(t, (): Response => answer("{}"))
  await assert.rejects(reply(history(1200).buildMessages("继续"), undefined, session), ContextBudgetError)
  assert.equal(requests.length, 4)
  assert.ok(requests.every((r): boolean => r.system.startsWith(compactionPrompt)))
  assert.partialDeepStrictEqual(events.at(-1), {
    status: "failed", contextBudget: { summarizedTurns: 0, blocked: { stage: "agent_loop", inputLimitTokens: 11399 } }
  })
})

test("当前问题本身过长时不调用模型", async (t): Promise<void> => {
  const { session, requests } = setup(t)
  await assert.rejects(reply(history(800).buildMessages("问".repeat(8000)), undefined, session), ContextBudgetError)
  assert.equal(requests.length, 0)
})

test("用户中止压缩时不重试也不降级发送原文", async (t): Promise<void> => {
  const controller = new AbortController()
  const { session, requests } = setup(t, (): Response => {
    controller.abort()
    return answer(JSON.stringify(summary))
  })
  await assert.rejects(reply(history(1460, 4).buildMessages("继续"), {
    signal: controller.signal, write(): void {}, end(): void {}
  }, session), { name: "AbortError" })
  assert.equal(requests.length, 1)
})

test("工具调用把输入推过硬上限时先压缩旧历史，当前问题和完整调用配对保留", async (t): Promise<void> => {
  const call = { type: "tool_use", name: "query_schedules", id: "q", input: { invalid: "字".repeat(4200) } }
  const { session, requests, events } = setup(t, (request, n): Response => {
    if (n === 1) return Response.json({ content: [call], stop_reason: "tool_use" })
    if (request.system.startsWith(compactionPrompt)) return answer(JSON.stringify(summary))
    return answer("完成")
  })
  await reply(history(640).buildMessages("本轮问题"), undefined, session)
  assert.ok(requests[1].system.startsWith(compactionPrompt + "\n\n<system-reminder>"))
  const calls = events.filter((event): boolean => event.event === "api.request")
  for (const [index, request] of requests.entries()) {
    assert.equal(request.max_tokens, Math.min(8192, 11400 - Number(calls[index].estimatedInputTokens)))
  }
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /本轮问题|invalid/)
  assert.partialDeepStrictEqual(requests.at(-1)?.messages.slice(-3), [
    { role: "user", content: "本轮问题" }, { role: "assistant", content: [call] },
    { role: "user", content: [{ tool_use_id: "q", is_error: true }] }
  ])
  assert.partialDeepStrictEqual(events.at(-1), { contextBudget: { compactions: [{ stage: "agent_loop" }] } })
})

test("预计输入低于 85% 时保留原文，达到阈值时立即压缩", async (t): Promise<void> => {
  const { session, requests, events } = setup(t)
  const messages = history(2, 1).buildMessages("继续")
  await reply(messages, undefined, session)
  const baseline = Number(events[0].estimatedInputTokens)
  for (const tokens of [10199, 10200]) {
    const extra = "a".repeat((tokens - baseline) * 4)
    const input = [messages[0], { ...messages[1], content: messages[1].content + extra }, messages[2]]
    await reply(input, undefined, session)
  }
  assert.equal(requests.length, 4)
  assert.equal(requests[1].system.split("<system-reminder>")[0], requests[0].system.split("<system-reminder>")[0])
  assert.ok(requests[2].system.startsWith(compactionPrompt + "\n\n<system-reminder>"))
  assert.partialDeepStrictEqual(events.at(-1), {
    contextBudget: { compactions: [{ beforeTokens: 10200, compressedTurns: 1 }] }
  })
})

test("使用项目默认容量时，SDK 能发送按模型最大输出配置的摘要请求", async (t): Promise<void> => {
  const limits = modelLimits["gpt-6-sol"]
  const { session, requests } = setup(t, undefined, limits)
  await reply(history(100000).buildMessages("继续"), undefined, session)
  assert.equal(requests.length, 2)
  assert.ok(requests[0].system.startsWith(compactionPrompt + "\n\n<system-reminder>"))
  assert.equal(requests[0].max_tokens, limits.maxOutputTokens)
  assert.equal(requests[1].messages[1].content, JSON.stringify(summary))
})

test("主循环、规划和最终回答共享摘要，分析只接收任务输入", async (t): Promise<void> => {
  const tasks = [
    { id: "read", type: "tool", tool: "query_schedules", input: { id: 3 }, description: "查询", dependsOn: [] },
    { id: "analyze", type: "llm", instruction: "提取时间", description: "分析", dependsOn: ["read"] }
  ]
  const { session, requests, events } = setup(t, (request): Response => {
    if (request.system.startsWith(compactionPrompt)) return answer(JSON.stringify(summary))
    if (request.tools?.some((tool): boolean => tool.name === "plan_and_execute") && !Array.isArray(request.messages.at(-1)?.content)) return planToolResponse()
    if (request.tools?.[0].name === "create_plan") {
      const call = { type: "tool_use", name: "create_plan", id: "p", input: { goal: "核对", tasks } }
      return Response.json({ stop_reason: "tool_use", content: [call] })
    }
    return answer("完成")
  })
  await reply(history(1460, 4).buildMessages("本轮问题"), undefined, session)
  assert.equal(requests.length, 6)
  const calls = events.filter((event): boolean => event.event === "api.request")
  assert.deepEqual(calls.map((event): unknown => event.stage), ["compaction", "agent_loop", "planner", "analysis", "final", "agent_loop"])
  for (const [index, request] of requests.entries()) {
    const expected = Math.min(8192, 11400 - Number(calls[index].estimatedInputTokens))
    assert.equal(request.max_tokens, expected)
    assert.equal(calls[index].outputLimitTokens, expected)
  }
  const [, agent, planner, analysis, final] = requests
  assert.equal(agent.messages[1].content, JSON.stringify(summary))
  assert.deepEqual(planner.messages.slice(0, -1), agent.messages.slice(0, -1))
  assert.match(String(planner.messages.at(-1)?.content), /本轮问题/)
  assert.deepEqual(final.messages.slice(0, -2), planner.messages)
  assert.equal(analysis.messages.length, 1)
  assert.doesNotMatch(JSON.stringify(analysis.messages), /开会一次|旧问题|本轮问题/)
})

test("增量压缩的后续批次失败时，保留上次摘要和全部未压缩轮次", async (t): Promise<void> => {
  const { session, requests, events } = setup(t, (request, n): Response => {
    if (!request.system.startsWith(compactionPrompt)) return answer("完成")
    if (n > 3) return answer("{}")
    return answer(JSON.stringify(summary))
  })
  const context = history(1460, 4)
  await reply(context.buildMessages("继续"), undefined, session)
  const previous = requests[1].messages
  for (let i = 0; i < 12; i++) context.rememberTurn("新增", "新".repeat(1200))
  await assert.rejects(reply(context.buildMessages("再次追问"), undefined, session), ContextBudgetError)
  assert.partialDeepStrictEqual(events.at(-1), {
    contextBudget: { summarizedTurns: 3, compactions: [{ compressedTurns: 0, failureCode: "INVALID_CONTEXT_SUMMARY" }] },
    stages: { compaction: { requests: 5, retries: 3 } }
  })
  await reply(history(1460, 4).buildMessages("继续"), undefined, session)
  assert.deepEqual(requests.at(-1)?.messages, previous)
})
