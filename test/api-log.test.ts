import assert from "node:assert/strict"
import { mkdtempDisposableSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { reply } from "../packages/agent-core/src/agent.ts"
import { ContextManager } from "../packages/agent-core/src/context-manager.ts"
import { createLogWriter } from "../packages/agent-core/src/logging/logger.ts"
import { LogSession } from "../packages/agent-core/src/logging/session.ts"
import { requestModel } from "../packages/agent-core/src/model.ts"
import { estimateText } from "../packages/agent-core/src/token-budget.ts"
import { parseRequest, type ModelRequest } from "./model-request.ts"
import { ContextValidationError, ModelRequestError } from "../packages/agent-core/src/errors.ts"
import { systemReminder } from "../packages/agent-core/src/system-reminder.ts"
import { agentInput } from "../packages/agent-core/src/agent-input.ts"

const usage = { input_tokens: 12, cache_creation_input_tokens: 5, cache_read_input_tokens: 2, output_tokens: 1 }
const question = { role: "user", content: "你好，邮箱 demo@example.com" } as const

function setup(t: TestContext, folder: string): LogSession {
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "secret-key" })
  return new LogSession(createLogWriter(folder))
}

function records(folder: string): Record<string, unknown>[] {
  const raw = readFileSync(join(folder, "agent.log"), "utf8")
  assert.doesNotMatch(raw, /demo@example.com|secret-key|authorization|cookie-value/)
  return raw.trim().split("\n").map((line): Record<string, unknown> => {
    const row: unknown = JSON.parse(line)
    assert.ok(row && typeof row === "object")
    return Object.fromEntries(Object.entries(row))
  })
}

test("按需发送结构化输出配置，日志和输入预算包含相同的 Schema", async (t): Promise<void> => {
  using folder = mkdtempDisposableSync(join(tmpdir(), "api-log-"))
  const session = setup(t, folder.path)
  const requests: ModelRequest[] = []
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    requests.push(parseRequest(init.body))
    return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "{}" }], usage })
  })
  const schema = { type: "object", properties: {}, additionalProperties: false }
  const outputConfig = { format: { type: "json_schema", schema } } as const
  const turn = session.startTurn()
  const config = { system: "生成摘要", stage: "compaction", turn, signal: new AbortController().signal } as const
  await requestModel([question], { ...config, outputConfig })
  await requestModel([question], config)
  turn.finish("success")
  assert.deepEqual(requests[0].output_config, outputConfig)
  assert.ok(!("output_config" in requests[1]))
  const [first, second] = records(folder.path).filter((row): boolean => row.event === "api.request")
  assert.partialDeepStrictEqual(first.body, { output_config: outputConfig })
  assert.equal(first.estimatedInputTokens, Number(second.estimatedInputTokens) + estimateText(JSON.stringify(outputConfig)))
})

test("每次调用先写请求，随后写响应和用量，最后写本轮及会话汇总", async (t): Promise<void> => {
  using folder = mkdtempDisposableSync(join(tmpdir(), "api-log-"))
  const session = setup(t, folder.path)
  t.mock.method(globalThis, "fetch", async (): Promise<Response> => {
    const last = records(folder.path).at(-1)
    assert.equal(last?.event, "api.request")
    return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "你好" }], usage },
      { headers: { "set-cookie": "cookie-value" } })
  })
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  for (const count of [1, 2]) {
    await reply([question], undefined, session)
    const rows = records(folder.path).slice(-4)
    assert.deepEqual(rows.map((row): unknown => row.event), ["api.request", "api.response", "usage.request", "usage.turn"])
    for (const row of rows) {
      assert.equal(row.turnId, rows[0].turnId)
      assert.equal(row.sessionId, session.id)
      assert.ok(row.time)
      assert.ok(row.level)
      if (row.event !== "usage.turn") assert.equal(row.requestId, rows[0].requestId)
    }
    assert.partialDeepStrictEqual(rows[0], {
      stage: "agent_loop", model: "gpt-6-sol", stream: false,
      body: { system: agentInput().system, messages: [{ role: "user", content: systemReminder() }, { role: "user", content: "你好，邮箱 [已脱敏]" }], tools: [{ name: "query_schedules" }, { name: "plan_and_execute" }] }
    })
    assert.partialDeepStrictEqual(rows[1], { body: { content: [{ text: "你好" }], usage } })
    assert.partialDeepStrictEqual(rows[2], { usage: { totalTokens: 20, totalInputTokens: 19, complete: true } })
    assert.partialDeepStrictEqual(rows[3], {
      contextBudget: { totalTurns: 0, summarizedTurns: 0 },
      stages: { agent_loop: { requests: 1 } }, turn: { totalTokens: 20 }, session: { totalTokens: 20 * count }
    })
  }
})

test("预算统计写入本轮汇总，生产日志不包含正文，模型失败后仍保留预算信息", async (t): Promise<void> => {
  using folder = mkdtempDisposableSync(join(tmpdir(), "api-log-"))
  const session = setup(t, folder.path)
  process.env.NODE_ENV = "production"
  const context = new ContextManager()
  for (let i = 1; i <= 12; i++) context.rememberTurn(`问题 ${i}`, `回答 ${i}`)
  const messages = context.buildMessages("之前说的那个时间呢？")
  const responses = [
    Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "请补充时间。" }] }),
    Response.json({ error: { message: "调用失败" } }, { status: 503 })
  ]
  const fetchModel = t.mock.method(globalThis, "fetch", async (): Promise<Response> => responses.shift()!)
  assert.equal(await reply(messages, undefined, session), "请补充时间。")
  await assert.rejects(reply(messages, undefined, session), ModelRequestError)
  await assert.rejects(reply(messages.slice(1), undefined, session), ContextValidationError)
  assert.equal(fetchModel.mock.callCount(), 2)
  const rows = records(folder.path)
  const summaries = rows.filter((row): boolean => row.event === "usage.turn")
  assert.deepEqual(summaries.map((row): unknown => row.status), ["success", "failed", "failed"])
  for (const row of summaries.slice(0, 2)) {
    assert.partialDeepStrictEqual(row.contextBudget, { triggerTokens: 892500, totalTurns: 12, summarizedTurns: 0 })
  }
  assert.equal(summaries[2].contextBudget, null)
  assert.ok(rows.every((row): boolean => row.event === "usage.turn" || !("contextBudget" in row)))
  assert.doesNotMatch(JSON.stringify(rows), /问题|回答|时间/)
})

function streamResponse(events: { type: string, [key: string]: unknown }[]): Response {
  const content = events.map((event): string => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")
  return new Response(content, { headers: { "content-type": "text/event-stream" } })
}

const start = [
  { type: "message_start", message: { role: "assistant", content: [], usage } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "第一段" } }
]
const output = { write(): void {}, end(): void {} }

test("流式结果只记录一次，采用最后的累计值，缺失 usage 时仍可回答", async (t): Promise<void> => {
  using folder = mkdtempDisposableSync(join(tmpdir(), "api-log-"))
  const session = setup(t, folder.path)
  const end = [
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" } },
    { type: "message_stop" }
  ]
  const responses = [
    streamResponse([...start, start[2], end[0],
      { type: "message_delta", delta: {}, usage: { output_tokens: 3 } },
      { ...end[1], usage: { output_tokens: 8 } }, end[2]]),
    streamResponse([{ type: "message_start", message: { role: "assistant", content: [] } }, ...start.slice(1), ...end])
  ]
  t.mock.method(globalThis, "fetch", async (): Promise<Response> => responses.shift()!)
  assert.equal(await reply([question], output, session), "第一段第一段")
  assert.equal(await reply([question], output, session), "第一段")
  const rows = records(folder.path)
  assert.equal(rows.length, 8)
  assert.partialDeepStrictEqual(rows[1], { body: { content: [{ text: "第一段第一段" }] } })
  assert.partialDeepStrictEqual(rows[2], { usage: { outputTokens: 8, totalTokens: 27 } })
  assert.partialDeepStrictEqual(rows[6], { usage: { outputTokens: null, totalTokens: null, complete: false } })
  assert.partialDeepStrictEqual(rows[7], { session: { requests: 2, incompleteRequests: 1, knownTokens: 27 } })
})

test("流中断保留已收到的文本和用量，HTTP 失败不记录请求头", async (t): Promise<void> => {
  using folder = mkdtempDisposableSync(join(tmpdir(), "api-log-"))
  const session = setup(t, folder.path)
  const responses = [streamResponse(start), Response.json({ error: { message: "secret-key" } }, { status: 503 })]
  t.mock.method(globalThis, "fetch", async (): Promise<Response> => responses.shift()!)
  await assert.rejects(reply([question], output, session), ModelRequestError)
  await assert.rejects(reply([question], undefined, session), ModelRequestError)
  const rows = records(folder.path)
  assert.partialDeepStrictEqual(rows[1], { event: "api.error", status: "interrupted", body: { content: [{ text: "第一段" }] } })
  assert.partialDeepStrictEqual(rows[2], { usage: { knownTokens: 20, totalTokens: null } })
  assert.partialDeepStrictEqual(rows[5], { event: "api.error", httpStatus: 503 })
  assert.partialDeepStrictEqual(rows[7], { status: "failed", session: { incompleteRequests: 2, requests: 2 } })
})

test("用户中止保留已知用量，生产日志不写请求和已收到的正文", async (t): Promise<void> => {
  using folder = mkdtempDisposableSync(join(tmpdir(), "api-log-"))
  const session = setup(t, folder.path)
  process.env.NODE_ENV = "production"
  const controller = new AbortController()
  t.mock.method(globalThis, "fetch", async (): Promise<Response> => streamResponse(start))
  await assert.rejects(reply([question], {
    signal: controller.signal,
    write(): void {
      controller.abort()
      controller.signal.throwIfAborted()
    },
    end(): void {}
  }, session), { name: "AbortError" })
  const rows = records(folder.path)
  assert.equal(rows.length, 4)
  assert.ok(rows.every((row): boolean => !("body" in row)))
  assert.partialDeepStrictEqual(rows[1], { status: "aborted", event: "api.error" })
  assert.partialDeepStrictEqual(rows[3], { status: "aborted", turn: { incompleteRequests: 1, knownTokens: 20 } })
})
