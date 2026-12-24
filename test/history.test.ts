import assert from "node:assert/strict"
import { test } from "node:test"
import { reply } from "../packages/agent-core/src/agent.ts"
import { ContextManager, type Message } from "../packages/agent-core/src/context-manager.ts"
import { ContextValidationError } from "../packages/agent-core/src/errors.ts"
import { lastToolResults, parseTurnRequest } from "./model-request.ts"

function conversation(turns: number): ContextManager {
  const context = new ContextManager()
  for (let i = 1; i <= turns; i++) context.rememberTurn(`问题 ${i}`, `回答 ${i}`)
  return context
}

test("模型请求前校验完整历史，错误只包含位置和原因，不请求模型", async (t): Promise<void> => {
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const fetchModel = t.mock.method(globalThis, "fetch", async (): Promise<Response> => Response.json({}))
  const user = { role: "user", content: "敏感问题" } as const
  const assistant = { role: "assistant", content: "敏感回答" } as const
  const cases: [Message[], number][] = [
    [[], 1],
    [[assistant, user], 1],
    [[user, user], 2],
    [[user, assistant], 3],
    [[user, assistant, assistant], 3],
    [[user, { role: "assistant", content: " " }, user], 2],
    [[{ role: "user", content: "\n" }], 1],
    [[user, user, ...conversation(12).buildMessages("追问")], 2]
  ]
  for (const [messages, position] of cases) {
    await assert.rejects(reply(messages), (error: unknown): boolean => {
      assert.ok(error instanceof ContextValidationError)
      assert.equal(error.code, "INVALID_CONTEXT")
      assert.ok(error.message.includes(`第 ${position} 条`))
      assert.doesNotMatch(error.message, /敏感/)
      return true
    })
  }
  assert.equal(fetchModel.mock.callCount(), 0)
})

test("预算充足时保留超过 10 轮的历史，普通查询保留原文，工具错误成对追加", async (t): Promise<void> => {
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "test" })
  const context = conversation(11)
  context.rememberTurn("周五去公司开会。", "会议在下午。")
  const messages = context.buildMessages("那周二呢？")
  const expected = structuredClone(messages)
  const call = { type: "tool_use", name: "query_schedules", id: "bad", input: { id: -1 } }
  const fetchModel = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    const request = parseTurnRequest(init.body)
    assert.deepEqual(request.messages.slice(0, expected.length), expected)
    if (request.messages.length === expected.length) return Response.json({ stop_reason: "tool_use", content: [call] })
    assert.equal(request.messages.length, expected.length + 2)
    assert.deepEqual(request.messages[expected.length], { role: "assistant", content: [call] })
    assert.partialDeepStrictEqual(lastToolResults(request.messages)[0], { tool_use_id: "bad", is_error: true })
    return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "请补充信息。" }] })
  })
  assert.equal(await reply(messages), "请补充信息。")
  assert.equal(fetchModel.mock.callCount(), 2)
  assert.deepEqual(context.buildMessages("那周二呢？"), messages)
})
