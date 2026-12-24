import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { AgentSession } from "@schedule/agent-core"
import { ScheduleStore } from "@schedule/agent-core/schedule"
import { mock, stream } from "./schedule-mock.ts"
import { lastToolResults, type ModelRequest } from "./model-request.ts"

const date = "2027-04-09"
const first = { date, purpose: "跑步" }
const second = { date, purpose: "读书" }
const chat = { type: "chat", content: "管理日程" } as const

function batch(...calls: [string, string, object][]): Response {
  function event(type: string, fields: object): string {
    return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`
  }
  const blocks = calls.map(([id, name, input], index): string =>
    event("content_block_start", { index, content_block: { type: "tool_use", id, name, input: {} } }) +
    event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }) +
    event("content_block_stop", { index }))
  return new Response(event("message_start", { message: { role: "assistant", content: [], usage: {} } }) +
    blocks.join("") + event("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } }) +
    event("message_stop", {}), { headers: { "content-type": "text/event-stream" } })
}

function setup(t: TestContext, replies: Response[], interactive = true): {
  store: ScheduleStore, session: AgentSession, requests: ModelRequest[]
} {
  const store = new ScheduleStore(":memory:")
  const session = new AgentSession({ schedules: store, interactive })
  t.after((): void => { session.close(); store.close() })
  const requests: ModelRequest[] = []
  mock(t, (request): Response => {
    requests.push(request)
    const response = replies.shift()
    assert.ok(response)
    return response
  })
  return { store, session, requests }
}

test("同批读写按顺序可见，跨轮去重并逐项返回模型", async (t): Promise<void> => {
  const { store, session, requests } = setup(t, [
    batch(["a", "create_schedule", first], ["b", "query_schedules", { date }],
      ["c", "create_schedule", second], ["d", "create_schedule", first]),
    batch(["e", "create_schedule", first], ["f", "update_schedule", { filter: { id: 1 }, change: { time: "早上" } }],
      ["g", "query_schedules", { date }]),
    stream("已安排跑步和读书。")
  ])
  let answer = ""
  await session.dispatch(chat, (event): void => {
    if (event.type === "turn.completed" && event.action === "chat") answer = event.answer
  })
  assert.equal(answer, "已安排跑步和读书。")
  assert.equal(requests.length, 3)
  const initial = lastToolResults(requests[1].messages)
  assert.deepEqual(initial.map((item): string => item.tool_use_id), ["a", "b", "c", "d"])
  assert.match(initial[1].content, /跑步/)
  assert.doesNotMatch(initial[1].content, /读书/)
  assert.match(initial[3].content, /重复请求/)
  const next = lastToolResults(requests[2].messages)
  assert.deepEqual(next.map((item): string => item.tool_use_id), ["e", "f", "g"])
  assert.match(next[0].content, /重复请求/)
  assert.match(next[2].content, /早上/)
  assert.match(next[2].content, /读书/)
  assert.equal(store.find().length, 2)
})

test("批次中一项失败时逐项回传，补充后只重试缺项", async (t): Promise<void> => {
  const { store, session, requests } = setup(t, [
    batch(["a", "create_schedule", first], ["b", "create_schedule", { purpose: "读书" }], ["c", "query_schedules", {}]),
    stream("askUserQuestion", { question: "哪天读书？" }),
    batch(["retry", "create_schedule", second]), stream("已添加两项。")
  ])
  await session.dispatch(chat, async (event): Promise<void> => {
    if (event.type === "question.requested") {
      await session.dispatch({ type: "answer", turnId: event.turnId, requestId: event.requestId, answer: date })
    }
  })
  assert.deepEqual(lastToolResults(requests[1].messages).map((entry): boolean => !!entry.is_error), [false, true, false])
  assert.match(lastToolResults(requests[3].messages)[0].content, /读书/)
  assert.equal(store.find().length, 2)
})

test("批量删除逐条授权，拒绝第一条后第二条仍需独立确认", async (t): Promise<void> => {
  const { store, session, requests } = setup(t, [
    batch(["a", "delete_schedule", { id: 1 }], ["b", "delete_schedule", { id: 2 }]), stream("只删除了读书。")
  ])
  store.create(first)
  store.create(second)
  const prompts: string[] = []
  await session.dispatch(chat, async (event): Promise<void> => {
    if (event.type !== "approval.requested") return
    prompts.push(event.preview)
    assert.equal(store.find().length, 2)
    await session.dispatch({ type: "approve", turnId: event.turnId, requestId: event.requestId, approved: prompts.length === 2 })
  })
  assert.match(prompts[0], /跑步/)
  assert.match(prompts[1], /读书/)
  assert.deepEqual(store.find().map((entry): string => entry.purpose), ["跑步"])
  const results = lastToolResults(requests[1].messages)
  assert.match(results[0].content, /已取消/)
  assert.match(results[1].content, /已删除/)
})

test("首项写入后中止，保留已完成项，停止后续工具和模型请求", async (t): Promise<void> => {
  const { store, session, requests } = setup(t, [
    batch(["a", "create_schedule", first], ["b", "create_schedule", second], ["c", "query_schedules", {}])
  ])
  const completed: string[] = []
  await assert.rejects(session.dispatch(chat, async (event): Promise<void> => {
    if (event.type !== "tool.result") return
    completed.push(event.callId)
    await session.dispatch({ type: "cancel", turnId: event.turnId })
  }), { name: "AbortError" })
  assert.deepEqual(completed, ["a"])
  assert.equal(requests.length, 1)
  assert.deepEqual(store.find().map((entry): string => entry.purpose), ["跑步"])
})

test("管道模式依次展示删除预览，后一个请求不能覆盖前一个", async (t): Promise<void> => {
  const { store, session } = setup(t, [
    batch(["a", "delete_schedule", { id: 1 }], ["b", "delete_schedule", { id: 2 }]), stream("等待确认。")
  ], false)
  store.create(first)
  store.create(second)
  const previews: string[] = []
  for (const content of ["删除两项", "确认删除", "取消删除"]) {
    await session.dispatch({ type: "chat", content }, (event): void => {
      if (event.type === "answer.local") previews.push(event.text)
    })
  }
  assert.match(previews[0], /跑步/)
  assert.match(previews[1], /读书/)
  assert.deepEqual(store.find().map((entry): string => entry.purpose), ["读书"])
})

test("同批添加发现前一项冲突，取消只跳过当前项，重复调用不再确认", async (t): Promise<void> => {
  const a = { ...first, time: "下午" }
  const b = { ...second, time: "14:30" }
  const { store, session, requests } = setup(t, [
    batch(["a", "create_schedule", a], ["b", "create_schedule", b], ["c", "create_schedule", b],
      ["d", "create_schedule", { ...second, time: "晚上" }]), stream("已添加两项。")
  ])
  let count = 0
  await session.dispatch(chat, async (event): Promise<void> => {
    if (event.type !== "approval.requested") return
    count++
    await session.dispatch({ type: "approve", turnId: event.turnId, requestId: event.requestId, approved: false })
  })
  assert.equal(count, 1)
  assert.deepEqual(store.find().map((item): string | undefined => item.time), ["下午", "晚上"])
  assert.equal(requests.length, 2)
  const results = lastToolResults(requests[1].messages)
  assert.match(results[1].content, /已取消添加/)
  assert.match(results[2].content, /重复请求/)
})

test("等待冲突确认时中止，当前项和后续项均不执行", async (t): Promise<void> => {
  const { store, session, requests } = setup(t, [
    batch(["a", "create_schedule", { ...second, time: "14:30" }], ["b", "create_schedule", first])
  ])
  store.create({ ...first, time: "14:30" })
  await assert.rejects(session.dispatch(chat, async (event): Promise<void> => {
    if (event.type === "approval.requested") await session.dispatch({ type: "cancel", turnId: event.turnId })
  }), { name: "AbortError" })
  assert.equal(requests.length, 1)
  assert.equal(store.find().length, 1)
})
