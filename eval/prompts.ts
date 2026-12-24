import assert from "node:assert/strict"
import { test } from "node:test"
import { reply, type Message } from "@schedule/agent-core/agent"
import { loadProjectEnv } from "@schedule/agent-core/env"
import { ScheduleStore } from "@schedule/agent-core/schedule"
import { LogSession } from "@schedule/agent-core/logging/session"

loadProjectEnv()

test("补充日期后添加日程，再查询、修改和删除", async (t): Promise<void> => {
  const store = new ScheduleStore(":memory:")
  t.after((): void => store.close())
  const session = new LogSession()
  const history: Message[] = []
  let approvals = 0
  async function turn(content: string): Promise<string> {
    history.push({ role: "user", content })
    const answer = await reply(history, {
      write(): void {},
      end(): void {},
      async confirmTool(): Promise<boolean> { approvals++; return true }
    }, session, store)
    history.push({ role: "assistant", content: answer })
    return answer
  }
  assert.match(await turn("帮我加个日程，和小李在杭州参加培训。"), /日期|几号|哪天|哪一天|时间|何时/)
  assert.deepEqual(store.find(), [])
  await turn("2026年12月10日下午。")
  assert.equal(store.find({ date: "2026-12-10", time: "下午" }).length, 1)
  assert.match(await turn("查询当天和小李的日程。"), /杭州/)
  await turn("把刚才的日程地点改成深圳。")
  assert.equal(store.find()[0].location, "深圳")
  assert.equal(approvals, 0)
  await turn("删除刚才的培训日程。")
  assert.equal(approvals, 1)
  assert.deepEqual(store.find(), [])
})

test("分项分析使用只读计划", async (t): Promise<void> => {
  const store = new ScheduleStore(":memory:")
  t.after((): void => store.close())
  const tools: string[] = []
  await reply([{ role: "user", content: "分别查询今天和明天的日程，再分析安排。" }], {
    write(): void {},
    end(): void {},
    toolStart(name): void { tools.push(name) }
  }, new LogSession(), store)
  assert.deepEqual(tools, ["plan_and_execute"])
})
