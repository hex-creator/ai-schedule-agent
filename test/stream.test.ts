import { stream as modelText } from "./schedule-mock.ts"
import { pipe } from "../apps/cli/src/pipe.ts"
import { AgentSession } from "@schedule/agent-core"
import { ScheduleStore } from "../packages/agent-core/src/schedule.ts"
import { ToolCallError } from "../packages/agent-core/src/errors.ts"
import assert from "node:assert/strict"
import { Readable } from "node:stream"
import type { Task } from "../packages/agent-core/src/plan.ts"
import { test } from "node:test"
import { agentInput } from "../packages/agent-core/src/agent-input.ts"
import { estimateInput, getModelLimits } from "../packages/agent-core/src/token-budget.ts"
import { reply } from "../packages/agent-core/src/agent.ts"
import { LogSession } from "../packages/agent-core/src/logging/session.ts"
import { lastToolResults, parseTurnRequest, parseTaskResults } from "./model-request.ts"

async function runPipe(): Promise<void> {
  const session = new AgentSession({ debugPlan: process.env.DEBUG_PLAN === "1" })
  try {
    await pipe(session)
  } finally {
    session.close()
  }
}

function event(type: string, fields: object = {}): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`
}

function startBlock(block: object): string {
  return event("message_start", { message: { role: "assistant", content: [], usage: {} } }) +
    event("content_block_start", { index: 0, content_block: block })
}

function delta(value: object): string {
  return event("content_block_delta", { index: 0, delta: value })
}

function finish(reason: string, outputTokens = 5): string {
  return event("content_block_stop", { index: 0 }) +
    event("message_delta", { delta: { stop_reason: reason }, usage: { output_tokens: outputTokens } }) +
    event("message_stop")
}

const headers = { "content-type": "text/event-stream" }

function planStream(): Response {
  return new Response(
    startBlock({ type: "tool_use", id: "delegate", name: "plan_and_execute", input: {} }) +
    delta({ type: "input_json_delta", partial_json: '{"goal":' }) +
    delta({ type: "input_json_delta", partial_json: JSON.stringify("分项查询日程") + "}" }) +
    finish("tool_use"), { headers }
  )
}

test("普通查询使用模型可用额度，流式回答超过 1024 Token 后仍能正常结束", async (t): Promise<void> => {
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const limits: number[] = []
  const text = "日程安排".repeat(300)
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    const request = parseTurnRequest(init.body)
    limits.push(request.max_tokens)
    return new Response(startBlock({ type: "text", text: "" }) +
      delta({ type: "text_delta", text }) + finish("end_turn", 1500), { headers })
  })
  for (const content of ["直接回答", "普通查询"]) {
    let received = ""
    const answer = await reply([{ role: "user", content }], {
      write(part): void { received += part },
      end(): void {}
    })
    assert.equal(received, text)
    assert.equal(answer, text)
  }
  assert.deepEqual(limits, [128000, 128000])
})

test("简单问题只请求一次，直接流式回复，可读取上轮对话", async (t): Promise<void> => {
  t.mock.property(process, "env", { ...process.env, ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const messages = [
    { role: "user", content: "第 2 条是什么？" },
    { role: "assistant", content: "明天去开会。" },
    { role: "user", content: "谢谢" }
  ] as const
  const mock = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    const body = parseTurnRequest(init.body)
    assert.deepEqual(body.messages, messages)
    assert.ok(body.tools?.some((tool): boolean => tool.name === "plan_and_execute"))
    return new Response(startBlock({ type: "text", text: "" }) +
      delta({ type: "text_delta", text: "不" }) +
      delta({ type: "text_delta", text: "客气。" }) + finish("end_turn"), { headers })
  })
  const fragments: string[] = []
  const usage: number[] = []
  const answer = await reply([...messages], {
    contextUsage(fraction): void { usage.push(fraction) },
    write(text): void { fragments.push(text) },
    end(): void {}
  })
  assert.equal(answer, "不客气。")
  assert.equal(usage.length, 2)
  const retained = estimateInput([...messages, { role: "assistant", content: answer }], agentInput())
  assert.equal(usage[1], retained / getModelLimits("gpt-6-sol").contextWindow)
  assert.deepEqual(fragments, ["不", "客气。"])
  assert.equal(mock.mock.callCount(), 1)
})

test("流式查询参数分段返回后把结果交回模型", async (t): Promise<void> => {
  t.mock.property(process, "env", { ...process.env, ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const fragments: string[] = []
  const fetchModel = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    const body = parseTurnRequest(init.body)
    assert.equal(body.stream, true)
    assert.ok(body.tools?.some((tool): boolean => tool.name === "query_schedules"))
    if (body.messages.length > 1) return modelText(lastToolResults(body.messages)[0].content)
    return new Response(
      event("message_start", { message: { role: "assistant", content: [], usage: {} } }) +
      startBlock({ type: "tool_use", id: "call-2", name: "query_schedules", input: {} }) +
      delta({ type: "input_json_delta", partial_json: '{"id":' }) +
      delta({ type: "input_json_delta", partial_json: "2}" }) + finish("tool_use"), { headers }
    )
  })

  const answer = await reply([{ role: "user", content: "第 2 条写了什么？" }], {
    write(text): void { fragments.push(text) },
    end(): void {}
  })
  assert.equal(fetchModel.mock.callCount(), 2)
  assert.deepEqual(fragments, [answer])
  assert.equal(answer, "未找到匹配的日程。")
})

test("流提前中断时拒绝本轮回答", async (t): Promise<void> => {
  t.mock.property(process, "env", { ...process.env, ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  t.mock.method(globalThis, "fetch", async (): Promise<Response> => new Response(
    startBlock({ type: "text", text: "" }) + delta({ type: "text_delta", text: "部分文本" }), { headers }
  ))
  const parts: string[] = []
  await assert.rejects(reply([{ role: "user", content: "你好" }], {
    write(text): void { parts.push(text) },
    end(): void {}
  }))
  assert.deepEqual(parts, ["部分文本"])
})

test("主循环组装分段工具参数，自动规划并执行后才流式回答", async (t): Promise<void> => {
  t.mock.property(process, "env", { ...process.env, ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const events: string[] = []
  const plan = {
    goal: "查询日程",
    tasks: [{
      id: "a", type: "tool", tool: "query_schedules", description: "查询第 1 条",
      input: { id: 1 }, dependsOn: []
    }]
  }
  const mock = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    const body = parseTurnRequest(init.body)
    if (body.messages.length === 1 && body.stream) return planStream()
    if (body.tool_choice?.name === "create_plan") {
      return Response.json({
        stop_reason: "tool_use", content: [{ type: "tool_use", id: "p", name: "create_plan", input: plan }]
      })
    }
    const result = lastToolResults(body.messages)[0]
    if (!body.stream) {
      assert.equal(result.tool_use_id, "p")
      assert.match(parseTaskResults(result.content)[0].result, /未找到匹配的日程/)
      return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "分析完成" }] })
    }
    assert.equal(result.tool_use_id, "delegate")
    assert.equal(result.content, "分析完成")
    return new Response(startBlock({ type: "text", text: "" }) +
      delta({ type: "text_delta", text: "第 1 条" }) +
      delta({ type: "text_delta", text: "是项目会议。" }) + finish("end_turn"), { headers })
  })
  const answer = await reply([{ role: "user", content: "规划查询第 1 条" }], {
    toolStart(name): void { events.push(name) },
    progress(event): void { events.push(event.type) },
    write(text): void { events.push(text) },
    end(): void {}
  })
  assert.equal(answer, "第 1 条是项目会议。")
  assert.deepEqual(events, ["plan_and_execute", "plan", "start", "complete", "第 1 条", "是项目会议。"])
  assert.equal(mock.mock.callCount(), 4)
})

test("CLI 中断的回答不写入历史，后续追问仍可看到上次成功的问答", async (t): Promise<void> => {
  const input = Readable.from(["你好\n中途失败\n谢谢\n/exit\n"])
  t.mock.getter(process, "stdin", (): Readable => input)
  t.mock.method(console, "log", (): void => {})
  const error = t.mock.method(console, "error", (): void => {})
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const requests: unknown[] = []
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    requests.push(parseTurnRequest(init.body).messages)
    const failed = requests.length === 2
    return new Response(startBlock({ type: "text", text: "" }) +
      delta({ type: "text_delta", text: failed ? "不完整的回复" : "您好" }) +
      (failed ? "" : finish("end_turn")), { headers })
  })
  await runPipe()
  assert.equal(error.mock.callCount(), 1)
  assert.equal(requests.length, 3)
  assert.deepEqual(requests[2], [
    { role: "user", content: "你好" }, { role: "assistant", content: "您好" }, { role: "user", content: "谢谢" }
  ])
})

test("CLI 的 /compact 直接生成摘要，空历史和重复命令不调用模型，清空后不复用摘要", async (t): Promise<void> => {
  const input = Readable.from([`/help\n/compact\n第一问${"文".repeat(300)}\n/compact\n/compact\n追问\n/clear\n/compact\n新问题\n/exit\n`])
  t.mock.getter(process, "stdin", (): Readable => input)
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "mock" })
  const lines: string[] = []
  t.mock.method(console, "log", (line: string): void => { lines.push(line) })
  const summary = { goals: [], facts: [{ turn: 1, text: "周一开会" }], corrections: [], completed: [], pending: [] }
  const requests: ReturnType<typeof parseTurnRequest>[] = []
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    const request = parseTurnRequest(init.body)
    requests.push(request)
    if (!request.stream) {
      return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(summary) }] })
    }
    return new Response(startBlock({ type: "text", text: "" }) +
      delta({ type: "text_delta", text: "完成" }) + finish("end_turn"), { headers })
  })
  await runPipe()
  assert.equal(requests.length, 4)
  assert.match(lines.join("\n"), /\/compact +立即压缩历史问答/)
  assert.equal(lines.filter((line): boolean => line.includes("没有需要压缩的新问答")).length, 3)
  assert.match(lines.join("\n"), /已压缩 1 轮问答。预计上下文用量 \d+ → \d+ Token/)
  assert.doesNotMatch(JSON.stringify(requests), /\/compact/)
  assert.equal(requests[1].tools, undefined)
  assert.match(JSON.stringify(requests[1].messages), /第一问/)
  assert.equal(requests[2].messages[1].content, JSON.stringify(summary))
  assert.equal(requests[2].messages[2].content, "追问")
  assert.deepEqual(requests[3].messages, [{ role: "user", content: "新问题" }])
})

test("CLI 的 /clear 重置历史、会话编号和累计用量", async (t): Promise<void> => {
  const input = Readable.from(["你好\n谢谢\n/clear\n你好\n/exit\n"])
  t.mock.getter(process, "stdin", (): Readable => input)
  t.mock.method(console, "log", (): void => {})
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const turns = t.mock.method(LogSession.prototype, "startTurn")
  const lengths: number[] = []
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    lengths.push(parseTurnRequest(init.body).messages.length)
    return new Response(startBlock({ type: "text", text: "" }) +
      delta({ type: "text_delta", text: "你好" }) + finish("end_turn"), { headers })
  })
  await runPipe()
  assert.deepEqual(lengths, [1, 3, 1])
  const [first, second, third] = turns.mock.calls.map((call): LogSession => {
    assert.ok(call.this instanceof LogSession)
    return call.this
  })
  assert.equal(first.id, second.id)
  assert.notEqual(first.id, third.id)
  assert.equal(first.usage.summary().outputTokens, 10)
  assert.equal(third.usage.summary().outputTokens, 5)
})

for (const debug of ["0", "1"]) {
  test(`CLI 仅在 DEBUG_PLAN=1 时打印每次失败的计划参数，当前值为 ${debug}`, async (t): Promise<void> => {
    const input = Readable.from(["制定计划查询日程\n/exit\n"])
    const errors: string[] = []
    t.mock.getter(process, "stdin", (): Readable => input)
    t.mock.method(console, "log", (): void => {})
    t.mock.method(console, "error", (message: string): void => { errors.push(message) })
    t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test", DEBUG_PLAN: debug })
    const plan = { goal: "仅调试时可见", tasks: [] }
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
      const request = parseTurnRequest(init.body)
      if (request.stream) {
        if (request.messages.length === 1) return planStream()
        assert.match(lastToolResults(request.messages)[0].content, /重试 3 次后仍失败/)
        return modelText("规划失败。")
      }
      return Response.json({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "p", name: "create_plan", input: plan }] })
    })
    await runPipe()
    if (debug === "1") {
      assert.equal(errors.length, 4)
      assert.ok(errors[0].includes(JSON.stringify(plan)))
      assert.match(errors[3], /第 4 次计划校验失败/)
    } else {
      assert.equal(errors.length, 0)
    }
  })
}

test("CLI 移除 /plan，模型自主调用计划工具，计划先展示，最终回答写入对话历史", async (t): Promise<void> => {
  const input = Readable.from(["/help\n/plan\n/plan 查第 1、3 条\n分别查第 1、3 条\n谢谢\n/exit\n"])
  const lines: string[] = []
  t.mock.getter(process, "stdin", (): Readable => input)
  t.mock.method(console, "log", (value: string): void => { lines.push(value) })
  t.mock.property(process, "env", { ...process.env, ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const plan = {
    goal: "查日程",
    tasks: [1, 3].map((scheduleId): Task => ({
      id: "t" + scheduleId, type: "tool", tool: "query_schedules",
      description: `查询第 ${scheduleId} 条`, input: { id: scheduleId }, dependsOn: []
    }))
  }
  const fetchModel = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    const body = parseTurnRequest(init.body)
    if (body.messages.length === 1 && body.stream) {
      assert.equal(body.messages[0].content, "分别查第 1、3 条")
      return planStream()
    }
    if (body.tool_choice?.type === "tool") {
      assert.equal(body.tool_choice.name, "create_plan")
      return Response.json({
        stop_reason: "tool_use", content: [{ type: "tool_use", id: "p", name: "create_plan", input: plan }]
      })
    }
    if (!body.stream) return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "分析完成" }] })
    const followup = body.messages.at(-1)?.content === "谢谢"
    if (followup) {
      assert.ok(body.tools?.some((tool): boolean => tool.name === "plan_and_execute"))
      assert.equal(body.messages[1].content, "已汇总")
      assert.equal(body.messages.length, 3)
    }
    return new Response(startBlock({ type: "text", text: "" }) +
      delta({ type: "text_delta", text: followup ? "不客气" : "已汇总" }) + finish("end_turn"), { headers })
  })
  await runPipe()
  assert.equal(fetchModel.mock.callCount(), 5)
  assert.equal(lines.filter((line): boolean => line.includes("未知命令")).length, 2)
  assert.doesNotMatch(lines.join("\n"), /\/plan/)
  assert.match(lines.join("\n"), /执行计划/)
  assert.doesNotMatch(lines.join("\n"), /✔|\d+\/\d+|\x1b/)
  for (const id of [1, 3]) {
    assert.deepEqual(lines.filter((line): boolean => line.includes(`[t${id}]`)), [`● [t${id}] 查询第 ${id} 条`])
  }
  assert.equal(lines.filter((line): boolean => line.includes("query_schedules")).length, 2)
})

test("CLI 流式安排日程由模型追问一次，清空后丢弃未完成的安排日程", async (t): Promise<void> => {
  const input = Readable.from(["帮我添加杭州的日程\n/clear\n/exit\n"])
  t.mock.getter(process, "stdin", (): Readable => input)
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "mock" })
  const lines: string[] = []
  t.mock.method(console, "log", (line: string): void => { lines.push(line) })
  const fetch = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    const request = parseTurnRequest(init.body)
    if (request.tool_choice?.type === "none") {
      assert.equal(lastToolResults(request.messages)[0].is_error, true)
      return new Response(startBlock({ type: "text", text: "" }) +
        delta({ type: "text_delta", text: "哪天开会？" }) + finish("end_turn"), { headers })
    }
    return streamedTool("create_schedule", { location: "杭州" })
  })
  await runPipe()
  assert.equal(fetch.mock.callCount(), 2)
  assert.equal(lines.filter((line): boolean => line.startsWith("助手 > 填写中")).length, 0)
  assert.match(lines.join("\n"), /已清空对话/)
})

function streamedTool(name: string, input: object, id: string = name): Response {
  return new Response(startBlock({ type: "tool_use", id, name, input: {} }) +
    delta({ type: "input_json_delta", partial_json: JSON.stringify(input) }) + finish("tool_use"), { headers })
}

test("无效计划目标仅返回配对错误，不能转为写入日程", async (t): Promise<void> => {
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const schedules = new ScheduleStore(":memory:")
  t.after((): void => schedules.close())
  const requests: ReturnType<typeof parseTurnRequest>[] = []
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    requests.push(parseTurnRequest(init.body))
    return requests.length === 1
      ? streamedTool("plan_and_execute", { goal: "   " }, "bad-goal")
      : streamedTool("create_schedule", { location: "杭州" })
  })
  await assert.rejects(reply([{ role: "user", content: "请制定查询计划" }], {
    write(): void {}, end(): void {}
  }, new LogSession(), schedules), ToolCallError)
  assert.equal(requests.length, 2)
  const feedback = lastToolResults(requests[1].messages)[0]
  assert.equal(feedback.tool_use_id, "bad-goal")
  assert.equal(feedback.is_error, true)
  assert.match(feedback.content, /goal/)
  assert.deepEqual(requests[1].tools?.map((tool): string => tool.name), ["query_schedules", "plan_and_execute"])
  assert.equal(schedules.find().length, 0)
})

test("追问后进入计划，规划和最终回答保留用户补充，不附带临时日程快照", async (t): Promise<void> => {
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const schedules = new ScheduleStore(":memory:")
  t.after((): void => schedules.close())
  schedules.create({ date: "2026-01-01", location: "杭州", people: "小李", purpose: "培训" })
  const initial = schedules.find()
  const user = "帮我制定日程查询计划"
  const supplement = { question: "需要查询哪条？", answer: "第 1 条" }
  const plan = {
    goal: "查询第 1 条",
    tasks: [{ id: "q", type: "tool", tool: "query_schedules", description: "查询", input: { id: 1 }, dependsOn: [] }]
  }
  const responses = [
    streamedTool("askUserQuestion", { question: supplement.question }),
    planStream(),
    Response.json({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "p", name: "create_plan", input: plan }] }),
    Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "分析完成" }] }),
    new Response(startBlock({ type: "text", text: "" }) + delta({ type: "text_delta", text: "已查询。" }) + finish("end_turn"), { headers })
  ]
  const requests: ReturnType<typeof parseTurnRequest>[] = []
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    requests.push(parseTurnRequest(init.body))
    const response = responses.shift()
    assert.ok(response)
    return response
  })
  const answer = await reply([{ role: "user", content: user }], {
    write(): void {}, end(): void {},
    async askUserQuestion(): Promise<string> { return supplement.answer }
  }, new LogSession(), schedules)
  assert.equal(answer, "已查询。")
  assert.equal(requests.length, 5)
  assert.deepEqual(requests[2].tools?.map((tool): string => tool.name), ["create_plan"])
  for (const request of requests.slice(2, 4)) {
    assert.equal(request.messages[0].content, JSON.stringify({
      user_message: user, goal: "分项查询日程", supplements: [supplement]
    }))
  }
  assert.deepEqual(schedules.find(), initial)
})

test("安排日程缺少日期时只开放追问，答复配对后在同一轮更新日程", async (t): Promise<void> => {
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const schedules = new ScheduleStore(":memory:")
  t.after((): void => schedules.close())
  const dates = { date: "2026-12-10" }
  const partial = { location: "杭州", people: "小李", purpose: "培训" }
  const responses = [
    streamedTool("create_schedule", partial),
    streamedTool("askUserQuestion", { question: "哪天出发？" }, "ask-date"),
    streamedTool("create_schedule", { ...partial, ...dates }),
    modelText("已添加日程，杭州培训。")
  ]
  const requests: ReturnType<typeof parseTurnRequest>[] = []
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    requests.push(parseTurnRequest(init.body))
    const next = responses.shift()
    assert.ok(next)
    return next
  })
  const answer = "2026-12-10"
  const result = await reply([{ role: "user", content: "帮我安排和小李去杭州培训" }], {
    write(): void {},
    end(): void {},
    async askUserQuestion(request): Promise<string> {
      assert.match(request.question, /出发/)
      assert.deepEqual(schedules.find(), [])
      return answer
    }
  }, new LogSession(), schedules)
  assert.match(result, /已添加日程/)
  assert.match(result, /杭州/)
  assert.equal(requests.length, 4)
  assert.match(lastToolResults(requests[3].messages)[0].content, /已添加日程/)
  assert.deepEqual(requests[1].tools?.map((tool): string => tool.name), ["askUserQuestion"])
  assert.deepEqual(requests[2].tools?.map((tool): string => tool.name), ["query_schedules", "plan_and_execute", "create_schedule", "update_schedule", "delete_schedule", "askUserQuestion"])
  assert.deepEqual(lastToolResults(requests[2].messages), [
    { type: "tool_result", tool_use_id: "ask-date", content: JSON.stringify({ answer }) }
  ])
  assert.partialDeepStrictEqual(schedules.find()[0], dates)
})

test("日程咨询可主动追问，错误参数交回模型修正，用户取消后不再调用模型", async (t): Promise<void> => {
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const options = ["开会", "学习"]
  const responses = [
    streamedTool("askUserQuestion", { question: "   ", confirmed: true }, "invalid"),
    streamedTool("askUserQuestion", { question: "哪类安排？", options }, "ask1"),
    streamedTool("askUserQuestion", { question: "在哪开会？" }, "ask2")
  ]
  const requests: ReturnType<typeof parseTurnRequest>[] = []
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    requests.push(parseTurnRequest(init.body))
    const next = responses.shift()
    assert.ok(next)
    return next
  })
  const questions: string[] = []
  const result = await reply([{ role: "user", content: "有哪些日程？" }], {
    write(): void {},
    end(): void {},
    async askUserQuestion(request): Promise<string | undefined> {
      questions.push(request.question)
      return request.options?.[0]
    }
  })
  assert.match(result, /已取消追问/)
  assert.deepEqual(questions, ["哪类安排？", "在哪开会？"])
  assert.ok(requests[0].tools?.some((tool): boolean => tool.name === "askUserQuestion"))
  assert.doesNotMatch(JSON.stringify(requests[0].tools), /"permission"/)
  assert.equal(lastToolResults(requests[1].messages)[0].is_error, true)
  assert.equal(lastToolResults(requests[2].messages)[0].content, JSON.stringify({ answer: "开会" }))
  assert.equal(requests.length, 3)
})

test("追问回答不能代替删除授权", async (t): Promise<void> => {
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const schedules = new ScheduleStore(":memory:")
  t.after((): void => schedules.close())
  schedules.create({ date: "2026-01-01", location: "杭州", people: "小李", purpose: "培训" })
  const responses = [
    streamedTool("askUserQuestion", { question: "查看哪一张？" }),
    streamedTool("delete_schedule", { id: 1 }), modelText("已取消删除。")
  ]
  t.mock.method(globalThis, "fetch", async (): Promise<Response> => {
    const next = responses.shift()
    assert.ok(next)
    return next
  })
  let approvals = 0
  const run = async (content: string): Promise<string> => reply([{ role: "user", content }], {
    write(): void {},
    end(): void {},
    async askUserQuestion(): Promise<string> { return "确认删除" },
    async confirmTool(): Promise<boolean> { approvals++; return false }
  }, new LogSession(), schedules)
  assert.match(await run("删除当前日程"), /已取消删除/)
  assert.equal(approvals, 1)
  assert.equal(schedules.find().length, 1)
})

test("追问工具请求参数不合规时，拒绝未经用户补充就写入日程", async (t): Promise<void> => {
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const schedules = new ScheduleStore(":memory:")
  t.after((): void => schedules.close())
  const responses = [
    streamedTool("askUserQuestion", { question: "去哪？", options: ["杭州", "杭州"] }),
    streamedTool("create_schedule", { location: "杭州" })
  ]
  t.mock.method(globalThis, "fetch", async (): Promise<Response> => {
    const next = responses.shift()
    assert.ok(next)
    return next
  })
  await assert.rejects(reply([{ role: "user", content: "新建日程" }], {
    write(): void {},
    end(): void {},
    async askUserQuestion(): Promise<string> { assert.fail("不能展示重复选项") }
  }, new LogSession(), schedules), ToolCallError)
  assert.equal(schedules.find().length, 0)
})
