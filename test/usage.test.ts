import assert from "node:assert/strict"
import { test } from "node:test"
import { LogSession } from "../packages/agent-core/src/logging/session.ts"
import { tokenCounts, UsageCounter } from "../packages/agent-core/src/logging/usage.ts"

test("总输入包含普通输入、缓存写入和读取，不重复累加缓存细分", (): void => {
  const counter = new UsageCounter()
  counter.record(tokenCounts({
    input_tokens: 30, cache_creation_input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 5,
    cache_creation: { ephemeral_5m_input_tokens: 10 }
  }), false, true)
  assert.deepEqual(counter.summary(), {
    inputTokens: 30, cacheWriteTokens: 10, cacheReadTokens: 20, outputTokens: 5,
    requests: 1, retries: 0, incompleteRequests: 0, complete: true, totalInputTokens: 60, totalTokens: 65, knownTokens: 65
  })
})

test("缺失和无效用量保留为未知，区分实际为零和部分可用的重试", (): void => {
  const counter = new UsageCounter()
  counter.record(tokenCounts(undefined), false, false)
  counter.record(tokenCounts({ input_tokens: -1, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: "7" }), true, true)
  counter.record(tokenCounts({ output_tokens: 2 }), true, false)
  assert.deepEqual(counter.summary(), {
    inputTokens: null, cacheWriteTokens: 0, cacheReadTokens: null, outputTokens: 7,
    requests: 3, retries: 2, incompleteRequests: 3, complete: false, totalInputTokens: null, totalTokens: null, knownTokens: 7
  })
})

test("并行请求按请求 ID 对应，重试按阶段和会话分别累计", (): void => {
  const events: Record<string, unknown>[] = []
  const session = new LogSession((_, fields): void => { events.push(fields) })
  const turn = session.startTurn()
  const first = turn.startRequest({ stage: "analysis", taskId: "a" }, "model", false, {})
  const second = turn.startRequest({ stage: "analysis", taskId: "b" }, "model", false, {})
  const usage = { input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 3, output_tokens: 4 }
  second({ status: "truncated", usage })
  first({ status: "success", usage })
  turn.startRequest({ stage: "analysis", taskId: "b", attempt: 2 }, "model", false, {})({ status: "success", usage })
  turn.finish("success")
  assert.notEqual(events[0].requestId, events[1].requestId)
  assert.equal(events[1].requestId, events[2].requestId)
  assert.equal(events[1].requestId, events[3].requestId)
  assert.equal(events[0].requestId, events[4].requestId)
  assert.equal(events[0].requestId, events[5].requestId)
  assert.deepEqual(events.at(-1)?.stages, { analysis: session.usage.summary() })
  assert.equal(session.usage.summary().retries, 1)
  assert.equal(session.usage.summary().totalTokens, 27)
  const next = session.startTurn()
  next.startRequest({ stage: "agent_loop" }, "model", true, {})({ status: "aborted", usage: { input_tokens: 6 } })
  next.finish("aborted")
  assert.notEqual(events[0].turnId, events.at(-1)?.turnId)
  assert.equal(session.usage.summary().requests, 4)
  assert.equal(session.usage.summary().knownTokens, 33)
  assert.equal(session.usage.summary().incompleteRequests, 1)
})
