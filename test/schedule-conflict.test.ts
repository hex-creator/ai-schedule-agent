import assert from "node:assert/strict"
import { mkdtempDisposableSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { ScheduleConflictError } from "@schedule/agent-core/errors"
import { ScheduleStore } from "@schedule/agent-core/schedule"
import { PendingApprovals } from "@schedule/agent-core/tools/pending-approval"
import { writeSchedule } from "@schedule/agent-core/tools/schedules"

const signal = new AbortController().signal
const first = { date: "2027-04-09", time: "下午", purpose: "开会" }
const second = { date: first.date, time: "14:30", purpose: "培训" }

test("冲突时拒绝或缺少授权均不保存，确认后保留两条日程", async (t): Promise<void> => {
  const store = new ScheduleStore(":memory:")
  t.after((): void => store.close())
  store.create(first)
  assert.match(await writeSchedule(store, "create_schedule", second, signal), /未执行/)
  const rejected = await writeSchedule(store, "create_schedule", second, signal, async (preview, _, label): Promise<boolean> => {
    assert.match(preview, /开会/)
    assert.match(preview, /14:30.*培训/)
    assert.equal(label, "仍然添加")
    return false
  })
  assert.match(rejected, /已取消添加/)
  assert.equal(store.find().length, 1)
  await writeSchedule(store, "create_schedule", second, signal, async (): Promise<boolean> => true)
  assert.equal(store.find().length, 2)
})

test("改期检查新时间，排除自身，仅改其他字段时不重复确认", async (t): Promise<void> => {
  const store = new ScheduleStore(":memory:")
  t.after((): void => store.close())
  store.create(first)
  const target = store.create({ ...second, date: "2027-04-10" })
  const filter = { id: target.id }
  let count = 0
  const update = (change: object): Promise<string> =>
    writeSchedule(store, "update_schedule", { filter, change }, signal, async (preview, _, label): Promise<boolean> => {
      assert.equal(label, "仍然修改")
      assert.match(preview, /开会/)
      return ++count === 2
    })
  await update({ date: first.date })
  assert.deepEqual(store.find(filter), [target])
  await update({ date: first.date })
  await update({ location: "家" })
  await update({ time: null })
  await update({ time: "18:00" })
  await update({ time: "晚上" })
  assert.equal(count, 2)
  assert.equal(store.find(filter)[0].time, "晚上")
})

test("等待期间允许其他连接写入，出现新冲突或已知冲突被修改时再次确认", async (): Promise<void> => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "approval-"))
  const file = join(directory.path, "shared.sqlite")
  const store = new ScheduleStore(file)
  const other = new ScheduleStore(file)
  try {
    const original = store.create(first)
    const previews: string[] = []
    await writeSchedule(store, "create_schedule", second, signal, async (preview): Promise<boolean> => {
      previews.push(preview)
      if (previews.length === 1) other.create({ ...second, purpose: "面试" })
      if (previews.length === 2) other.update(original, { purpose: "复盘" })
      return previews.length < 3
    })
    assert.equal(previews.length, 3)
    assert.match(previews[1], /面试/)
    assert.match(previews[2], /复盘/)
    assert.deepEqual(other.find({ purpose: "培训" }), [])
  } finally {
    other.close()
    store.close()
  }
})

test("正在修改的日程被他人更新后，旧授权不能覆盖新内容", async (t): Promise<void> => {
  const store = new ScheduleStore(":memory:")
  t.after((): void => store.close())
  store.create(first)
  const target = store.create({ ...second, time: "早上" })
  const input = { filter: { id: target.id }, change: { time: second.time } }
  await assert.rejects(writeSchedule(store, "update_schedule", input, signal, async (): Promise<boolean> => {
    store.update(target, { purpose: "学习" })
    return true
  }), ScheduleConflictError)
  assert.equal(store.find({ purpose: "学习" })[0].time, "早上")
  await writeSchedule(store, "create_schedule", { ...first, time: "晚上" }, signal)
})

test("管道确认区分操作类型，新冲突在后续删除之前重新展示", async (t): Promise<void> => {
  const store = new ScheduleStore(":memory:")
  t.after((): void => store.close())
  const pending = new PendingApprovals()
  store.create(first)
  await writeSchedule(store, "create_schedule", second, signal, undefined, pending)
  await writeSchedule(store, "delete_schedule", { id: 1 }, signal, undefined, pending)
  assert.match(pending.preview ?? "", /确认添加/)
  assert.match(pending.consume("确认删除") ?? "", /不匹配/)
  store.create({ ...second, purpose: "面试" })
  assert.match(pending.consume("确认添加") ?? "", /面试/)
  assert.equal(store.find().length, 2)
  assert.match(pending.consume("确认添加") ?? "", /确认删除/)
  assert.equal(store.find().length, 3)
  pending.consume("取消删除")
  assert.equal(pending.preview, undefined)
})
