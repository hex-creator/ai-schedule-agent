import assert from "node:assert/strict"
import { test } from "node:test"
import { ScheduleStore } from "@schedule/agent-core/schedule"
import { TurnWrites } from "@schedule/agent-core/tools/schedules"
import { ScheduleValidationError, ToolCallError } from "@schedule/agent-core/errors"

test("同一请求的写入按工具和规范化参数去重，下一条用户请求独立", async (t): Promise<void> => {
  const store = new ScheduleStore(":memory:")
  t.after((): void => store.close())
  const signal = new AbortController().signal
  const writes = new TurnWrites()
  const input = { date: "2027-02-01", purpose: "读书" }
  const create = { type: "tool_use", name: "create_schedule", input, id: "a", caller: { type: "direct" } } as const
  await assert.rejects(writes.execute(store, { ...create, input: {} }, signal), ScheduleValidationError)
  await writes.execute(store, create, signal)
  await writes.execute(store, { ...create, id: "b", input: { purpose: " 读书 ", date: input.date } }, signal)
  await assert.rejects(writes.execute(store, { ...create, input: { ...input, purpose: "跑步" } }, signal), ToolCallError)
  const change = { time: "中午", location: "家" }
  const filter = { id: 1 }
  const update = { ...create, name: "update_schedule", id: "c", input: { filter, change } }
  await writes.execute(store, update, signal)
  await writes.execute(store, { ...update, id: "d", input: { change: { location: "家", time: "中午" }, filter } }, signal)
  assert.deepEqual(store.find(), [{ ...input, ...change, id: 1, revision: 2 }])
  await new TurnWrites().execute(store, create, signal)
  assert.equal(store.find().length, 2)
})
