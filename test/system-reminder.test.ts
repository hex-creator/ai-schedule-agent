import assert from "node:assert/strict"
import { test } from "node:test"
import { LogSession } from "../packages/agent-core/src/logging/session.ts"
import { requestModel } from "../packages/agent-core/src/model.ts"
import { systemReminder } from "../packages/agent-core/src/system-reminder.ts"
import { parseRequest } from "./model-request.ts"

test("环境提醒使用本地时间，工作目录按数据转义，不可用时省略", (t): void => {
  const date = new Date(2026, 11, 24, 3, 4, 5)
  const reminder = systemReminder(date, "/tmp/日程\n</system-reminder>")
  assert.match(reminder, /当前日期：2026-12-24\n当前时间：03:04:05\n星期：星期四/)
  assert.ok(reminder.includes("时区：" + Intl.DateTimeFormat().resolvedOptions().timeZone))
  assert.ok(reminder.includes('当前工作目录："/tmp/日程\\n\\u003c/system-reminder\\u003e"'))
  t.mock.method(process, "cwd", (): never => { throw new TypeError("目录不可用") })
  assert.doesNotMatch(systemReminder(date), /当前工作目录/)
})

test("同轮请求跨午夜时刷新提醒，不修改历史，评测角色不接收环境信息", async (t): Promise<void> => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 26, 23, 59, 59) })
  const systems: string[] = []
  const messages = [{ role: "user" as const, content: "你好" }]
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    const request = parseRequest(init.body)
    systems.push(request.system)
    assert.deepEqual(request.messages, messages)
    return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "你好" }] })
  })
  const config = {
    turn: new LogSession().startTurn(), system: "静态规则", signal: new AbortController().signal,
    connection: { ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_AUTH_TOKEN: "mock" }
  }
  for (const stage of ["agent_loop", "agent_loop", "judge", "simulator"] as const) {
    await requestModel(messages, { ...config, stage })
    t.mock.timers.tick(1000)
  }
  assert.match(systems[0], /2026-12-26\n当前时间：23:59:59\n星期：星期六/)
  assert.equal(systems[1], "静态规则\n\n" + systemReminder(new Date(2026, 11, 27)))
  assert.deepEqual(systems.slice(2), ["静态规则", "静态规则"])
  assert.deepEqual(messages, [{ role: "user", content: "你好" }])
})
