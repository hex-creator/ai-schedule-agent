import assert from "node:assert/strict"
import { test } from "node:test"
import { overlaps } from "@schedule/agent-core/schedule-time"
import { ScheduleStore } from "@schedule/agent-core/schedule"

test("时段按左闭右开匹配，具体时刻只与相同时刻或所属时段冲突", (): void => {
  for (const [period, before, start, last, end] of [
    ["早上", "05:59", "06:00", "11:59", "12:00"],
    ["中午", "11:59", "12:00", "13:59", "14:00"],
    ["下午", "13:59", "14:00", "17:59", "18:00"],
    ["晚上", "17:59", "18:00", "23:59", "00:00"]
  ]) {
    assert.ok(overlaps(period, period))
    assert.ok(overlaps(period, start))
    assert.ok(overlaps(last, period))
    assert.ok(!overlaps(period, before))
    assert.ok(!overlaps(end, period))
  }
  assert.ok(overlaps("01:00", "01:00"))
  assert.ok(!overlaps("14:00", "14:30"))
  assert.ok(!overlaps("下午", "晚上"))
  assert.ok(!overlaps(undefined, "下午"))
  assert.ok(!overlaps(undefined, undefined))
})

test("按时段查询包含具体时刻，精确时刻不会匹配整个时段", (t): void => {
  const store = new ScheduleStore(":memory:")
  t.after((): void => store.close())
  for (const time of ["下午", "14:30", "18:00", "中午", "13:59"]) {
    store.create({ date: "2027-04-09", time, purpose: "运动" })
  }
  assert.deepEqual(store.find({ time: "下午" }).map((row): string | undefined => row.time), ["下午", "14:30"])
  assert.equal(store.find({ time: "14:30" }).length, 1)
})
