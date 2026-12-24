import { mkdtempDisposableSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { writeSchedule } from "@schedule/agent-core/tools/schedules"
import assert from "node:assert/strict"
import { test } from "node:test"
import { ScheduleStore } from "@schedule/agent-core/schedule"
import { ScheduleConflictError, ScheduleValidationError } from "@schedule/agent-core/errors"

const data = { date: "2028-02-29", location: "会议室", people: "张三、李四", purpose: "项目评审" }

test("日程支持重叠、时段、精确时刻和组合查询", (t): void => {
  const store = new ScheduleStore(":memory:")
  t.after((): void => store.close())
  for (const time of ["早上", "中午", "下午", "晚上", "09:15", "09:15"]) store.create({ ...data, time })
  const first = store.create(data)
  assert.deepEqual(store.find()[0], first)
  assert.equal(store.find({ from: data.date, to: data.date, people: "张三", location: "会议", purpose: "评审" }).length, 7)
  assert.equal(store.find({ from: "2028-03-01" }).length, 0)
  assert.equal(store.find({ time: "09:15" }).length, 2)
  const saved = store.update(first, { time: "中午", location: "大厅" })
  assert.equal(saved.people, data.people)
  assert.throws((): void => store.delete(first), ScheduleConflictError)
  assert.equal(store.update(saved, { time: null }).time, undefined)
})

test("拒绝无效日期、时刻、缺项、空值和逆序日期范围", (t): void => {
  const store = new ScheduleStore(":memory:")
  t.after((): void => store.close())
  for (const change of [{ date: "2027-02-29" }, { date: "" }, { time: "24:00" }, { people: " " }, { location: null }, { purpose: "" }, { end: "11:00" }]) {
    assert.throws((): void => { store.create({ ...data, ...change }) }, ScheduleValidationError)
  }
  assert.throws((): void => { store.create({ date: data.date }) }, ScheduleValidationError)
  assert.throws((): void => { store.find({ from: "2026-01-02", to: "2026-01-01" }) }, ScheduleValidationError)
  assert.deepEqual(store.find(), [])
})

test("修改和删除遇到多个匹配项时先选择，删除须独立确认", async (t): Promise<void> => {
  const store = new ScheduleStore(":memory:")
  t.after((): void => store.close())
  const signal = new AbortController().signal
  const run = (name: string, input: unknown, approved?: boolean): Promise<string> =>
    writeSchedule(store, name, input, signal, approved === undefined ? undefined : async (): Promise<boolean> => approved)
  await run("create_schedule", data)
  await run("create_schedule", data)
  const filter = { people: "李四" }
  const change = { purpose: "复盘" }
  await assert.rejects(run("update_schedule", { filter, change }), ScheduleValidationError)
  await assert.rejects(run("delete_schedule", filter, true), ScheduleValidationError)
  assert.equal(store.find({ purpose: data.purpose }).length, 2)
  await run("update_schedule", { filter: { id: 2 }, change })
  assert.equal(store.find(change)[0].id, 2)
  await run("delete_schedule", change)
  await run("delete_schedule", change, false)
  assert.equal(store.find().length, 2)
  await run("delete_schedule", change, true)
  assert.deepEqual(store.find().map((entry): number => entry.id), [1])
})

test("共享日程库支持按日期和具体时刻组合查询，不推算未标明的时刻", (): void => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "schedules-"))
  const file = join(directory.path, "shared.sqlite")
  const first = new ScheduleStore(file)
  const second = new ScheduleStore(file)
  try {
    first.create(data)
    for (const time of ["早上", "09:15", "11:30", "13:00"]) first.create({ ...data, time })
    const matches = second.find({ date: data.date, fromTime: "09:15", toTime: "11:30", people: "李四" })
    assert.deepEqual(matches.map((entry): string | undefined => entry.time), ["09:15", "11:30"])
    assert.equal(first.find({ fromTime: "12:00" }).length, 1)
    assert.throws((): void => { first.find({ fromTime: "12:00", toTime: "09:00" }) }, ScheduleValidationError)
    first.update(matches[0], { people: "小周" })
    assert.throws((): void => second.delete(matches[0]), ScheduleConflictError)
    first.close()
    assert.equal(first.find({ people: "小周" }).length, 1)
  } finally {
    first.close()
    second.close()
  }
})

test("只填日期和事由即可保存，地点和人物可分别补充或清除", async (t): Promise<void> => {
  const store = new ScheduleStore(":memory:")
  t.after((): void => store.close())
  const signal = new AbortController().signal
  const minimal = { date: data.date, purpose: data.purpose }
  const created = await writeSchedule(store, "create_schedule", minimal, signal)
  assert.equal(created, "已添加日程 #1 · " + data.date + " · " + data.purpose)
  assert.deepEqual(store.find(), [{ ...minimal, id: 1, revision: 1 }])
  const filter = { id: 1 }
  const change = async (fields: object): Promise<string> =>
    writeSchedule(store, "update_schedule", { filter, change: fields }, signal)
  await change({ people: data.people })
  await change({ location: data.location })
  assert.deepEqual(store.find({ people: "张三" }), [{ ...data, id: 1, revision: 3 }])
  await change({ location: null })
  assert.equal(store.find()[0].people, data.people)
  await change({ people: null })
  assert.deepEqual(store.find(), [{ ...minimal, id: 1, revision: 5 }])
  assert.throws((): void => { store.create({ purpose: data.purpose }) }, ScheduleValidationError)
})
