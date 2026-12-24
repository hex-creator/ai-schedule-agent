import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import type { AgentEvent } from "@schedule/protocol"
import { AgentSession } from "@schedule/agent-core/session"
import { ScheduleStore } from "@schedule/agent-core/schedule"
import { LogSession } from "@schedule/agent-core/logging/session"
import { parseRequest, type ModelRequest } from "./model-request.ts"

function stream(name?: string, input: object = {}): Response {
  const block = name ? { type: "tool_use", id: "call", name, input: {} } : { type: "text", text: "" }
  const delta = name ? { type: "input_json_delta", partial_json: JSON.stringify(input) } : { type: "text_delta", text: "收到" }
  const events = [
    { type: "message_start", message: { role: "assistant", content: [], usage: {} } },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: name ? "tool_use" : "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" }
  ]
  return new Response(events.map((entry): string => `event: ${entry.type}\ndata: ${JSON.stringify(entry)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } })
}

function setup(t: TestContext, ...responses: Response[]): {
  session: AgentSession, schedules: ScheduleStore, requests: ModelRequest[], logs: Record<string, unknown>[]
} {
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "mock" })
  const requests: ModelRequest[] = []
  const logs: Record<string, unknown>[] = []
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    requests.push(parseRequest(init.body))
    const response = responses.shift()
    assert.ok(response)
    return response
  })
  const log = new LogSession((_, fields): void => { logs.push(fields) })
  const schedules = new ScheduleStore(":memory:")
  const session = new AgentSession({ schedules, log, interactive: true })
  t.after((): void => { session.close(); schedules.close() })
  return { session, schedules, requests, logs }
}

test("会话按序发送事件，区分模型流和轮次，追问补充只保留一次，清空后更换会话", async (t): Promise<void> => {
  const { session, requests, logs } = setup(t, stream("askUserQuestion", { question: "事由？" }), stream(), stream(), stream())
  const events: AgentEvent[] = []
  await session.dispatch({ type: "chat", content: "安排日程" }, async (event): Promise<void> => {
    events.push(event)
    if (event.type !== "question.requested") return
    const { turnId, requestId } = event
    await assert.rejects(session.dispatch({ type: "approve", approved: true, turnId, requestId }), { code: "INVALID_INTERACTION" })
    const answer = { type: "answer", turnId, requestId, answer: "培训" } as const
    await session.dispatch(answer)
    await assert.rejects(session.dispatch(answer), { code: "INVALID_INTERACTION" })
  })
  assert.deepEqual(events.map((e): number => e.sequence), events.map((_, i): number => i + 1))
  assert.equal(events.filter((e): boolean => e.type === "output.ended").length, 2)
  assert.deepEqual(events.filter((e): boolean => e.type.startsWith("turn.")).map((e): string => e.type), ["turn.started", "turn.completed"])
  assert.ok(logs.every((entry): boolean => entry.sessionId === events[0].sessionId && entry.turnId === events[0].turnId))
  await session.dispatch({ type: "chat", content: "继续" })
  assert.equal(JSON.stringify(requests[2].messages).match(/培训/g)?.length, 1)
  await session.dispatch({ type: "clear" })
  await session.dispatch({ type: "chat", content: "你好" }, (e): void => { assert.notEqual(e.sessionId, events[0].sessionId) })
  assert.equal(requests[3].messages.length, 2)
  assert.match(String(requests[3].messages[0].content), /^<system-reminder>/)
  assert.deepEqual(requests[3].messages[1], { role: "user", content: "你好" })
})

test("等待授权时拒绝并发操作，中止后不能复用授权，只有新确认能删除", async (t): Promise<void> => {
  const { session, schedules } = setup(t, stream("delete_schedule", { id: 1 }), stream("delete_schedule", { id: 1 }), stream())
  schedules.create({ date: "2026-01-01", location: "杭州", people: "小李", purpose: "培训" })
  const chat = { type: "chat", content: "删除" } as const
  const pending = Promise.withResolvers<Extract<AgentEvent, { type: "approval.requested" }>>()
  const events: string[] = []
  const first = session.dispatch(chat, (event): void => {
    events.push(event.type)
    if (event.type === "approval.requested") pending.resolve(event)
  })
  const { turnId, requestId } = await pending.promise
  for (const command of [chat, { type: "compact" }, { type: "clear" }] as const) {
    await assert.rejects(session.dispatch(command), { code: "SESSION_BUSY" })
  }
  await assert.rejects(session.dispatch({ type: "answer", turnId, requestId, answer: "确认删除" }), { code: "INVALID_INTERACTION" })
  await session.dispatch({ type: "cancel", turnId })
  await assert.rejects(first, { name: "AbortError" })
  assert.equal(events.at(-1), "turn.cancelled")
  assert.equal(schedules.find().length, 1)
  await session.dispatch(chat, async (event): Promise<void> => {
    if (event.type !== "approval.requested") return
    const approval = { type: "approve", turnId, requestId, approved: true } as const
    await assert.rejects(session.dispatch(approval), { code: "INVALID_INTERACTION" })
    await assert.rejects(session.dispatch({ ...approval, turnId: event.turnId }), { code: "INVALID_INTERACTION" })
    await session.dispatch({ ...approval, turnId: event.turnId, requestId: event.requestId })
  })
  assert.equal(schedules.find().length, 0)
})

test("失败只发一个终态，关闭后拒绝新请求", async (t): Promise<void> => {
  const { session } = setup(t)
  const events: AgentEvent[] = []
  await assert.rejects(session.dispatch({ type: "chat", content: "" }, (e): void => { events.push(e) }))
  assert.deepEqual(events.map((e): string => e.type), ["turn.started", "turn.failed"])
  assert.partialDeepStrictEqual(events.at(-1), { code: "INVALID_CONTEXT" })
  session.close()
  await assert.rejects(session.dispatch({ type: "compact" }), { code: "SESSION_CLOSED" })
})

test("管道确认只限下一条消息，清空后失效，其他连接修改后不能删除", async (t): Promise<void> => {
  const { schedules } = setup(t, ...Array.from({ length: 3 }, (): Response[] => [stream("delete_schedule", { id: 1 }), stream()]).flat())
  schedules.create({ date: "2026-12-10", location: "杭州", people: "小李", purpose: "培训" })
  const session = new AgentSession({ schedules, log: new LogSession((): void => {}) })
  t.after((): void => session.close())
  async function send(content: string): Promise<string> {
    let answer = ""
    await session.dispatch({ type: "chat", content }, (event): void => {
      if (event.type === "answer.local") answer = event.text
    })
    return answer
  }
  assert.match(await send("删除培训"), /确认删除/)
  await session.dispatch({ type: "clear" })
  assert.match(await send("确认删除"), /没有待确认/)
  await send("删除培训")
  schedules.update(schedules.find()[0], { location: "深圳" })
  await assert.rejects(send("确认删除"), { code: "SCHEDULE_CONFLICT" })
  assert.equal(schedules.find().length, 1)
  await send("删除培训")
  assert.match(await send("确认删除"), /已删除/)
  assert.equal(schedules.find().length, 0)
  assert.match(await send("确认删除"), /没有待确认/)
})
