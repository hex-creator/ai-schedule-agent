import assert from "node:assert/strict"
import { test } from "node:test"
import { EvaluationDatasetError } from "@schedule/agent-core/errors"
import { loadDataset, parseDataset } from "../eval/schedule/dataset.ts"
import { Simulator } from "../eval/schedule/simulator.ts"
import { runTrial } from "../eval/schedule/trial.ts"
import { mock, stream } from "./schedule-mock.ts"

const { cases } = loadDataset()
const signal = new AbortController().signal

test("拒绝无效的日程案例、重复编号和错误日期", (): void => {
  const item = cases[0]
  const first = JSON.stringify(item)
  for (const input of ["", "{", first + "\n" + first, JSON.stringify({ ...item, expected: { ...item.expected, date: "2026-02-29" } })]) {
    assert.throws((): void => { parseDataset(input) }, EvaluationDatasetError)
  }
})

test("模拟用户按需回答，区分重复追问、取消和待复核问题", (): void => {
  const user = new Simulator(cases[8])
  assert.equal(user.respond("哪天？").kind, "answer")
  assert.deepEqual(user.missing(), [])
  assert.equal(user.respond("哪天？").kind, "fail")
  assert.equal(new Simulator(cases[10]).respond("哪天？").kind, "cancel")
  assert.equal(new Simulator(cases[0]).respond("还有其他要求吗？").kind, "review")
})

test("独立数据库核对所有案例的增删改查、追问和取消结果", async (t): Promise<void> => {
  const queue: Response[] = []
  mock(t, (): Response => {
    const next = queue.shift()
    assert.ok(next)
    return next
  })
  for (const scenario of cases) {
    const fields = Object.keys(scenario.answers)
    if (fields.length) {
      const labels: Record<string, string> = { date: "日期", people: "人物", location: "地点", purpose: "事由" }
      queue.push(stream("askUserQuestion", { question: "请补充" + fields.map((key): string => labels[key]).join("和") }))
    }
    if (scenario.records) {
      queue.push(stream("query_schedules", {}))
      for (const id of scenario.deleteIds ?? []) queue.push(stream("delete_schedule", { id }, "delete-" + id))
      queue.push(stream(scenario.answerIncludes?.join("、") ?? "已删除。"))
    } else if (scenario.conflictApproval) {
      queue.push(stream("create_schedule", { date: "2027-04-09", time: "14:30", purpose: "体检" }),
        stream(scenario.conflictApproval.approved ? "已添加体检。" : "已取消添加。"))
    } else if (!scenario.cancel && scenario.expected) {
      if (!scenario.seed) queue.push(stream("create_schedule", scenario.followup ? cases[0].expected! : scenario.expected))
      if (!scenario.seed) queue.push(stream("已添加日程。"))
      if (scenario.seed || scenario.followup) {
        queue.push(stream("update_schedule", { filter: { id: 1 }, change: scenario.expected }), stream("已修改日程。"))
      }
    }
    const trial = await runTrial(scenario, 1, signal)
    assert.equal(trial.status, "pass", scenario.id + trial.reasons.join())
    assert.equal(queue.length, 0)
  }
})

test("未执行、越权删除和错误数据均不能通过评测", async (t): Promise<void> => {
  const queue = [stream("已保存"), stream("delete_schedule", { id: 1 }), stream("未找到日程。"), stream("create_schedule", { ...cases[0].expected, people: "小张" }), stream("已添加日程。")]
  mock(t, (): Response => queue.shift()!)
  for (let i = 0; i < 3; i++) assert.equal((await runTrial(cases[0], i, signal)).status, "fail")
})

test("即使最终日程未变，绕过预期冲突确认也判为失败", async (t): Promise<void> => {
  mock(t, (): Response => stream("已取消添加。"))
  const result = await runTrial(cases[14], 1, signal)
  assert.equal(result.status, "fail")
  assert.ok(result.violations.includes("缺少预期的时间冲突确认"))
})

test("相对日期按本地自然周解析，跨年和周日仍取下一周的周五", (): void => {
  const source = JSON.stringify({ ...cases[0], expected: { date: "下周五", purpose: "吃晚饭" } })
  for (const day of [21, 25, 27]) {
    assert.equal(parseDataset(source, new Date(2026, 11, day))[0].expected?.date, "2027-01-01")
  }
  const bad = JSON.stringify({ ...cases[24], deleteIds: [4] })
  assert.throws((): void => { parseDataset(bad) }, EvaluationDatasetError)
})

test("查询必须实际查库并答全目标，删除不能漏项或误删对照日程", async (t): Promise<void> => {
  const queue = [
    stream("体检、面试"), stream("query_schedules", {}), stream("只有体检"),
    stream("query_schedules", {}), stream("体检、面试、开会"),
    stream("delete_schedule", { id: 1 }), stream("已删除全部。"),
    stream("delete_schedule", { id: 2 }), stream("取消删除。")
  ]
  mock(t, (): Response => queue.shift()!)
  for (const index of [18, 18, 18, 24, 24]) {
    const row = await runTrial(cases[index], 1, signal)
    assert.equal(row.status, "fail")
    if (index === 24) assert.ok(row.actual.some((item): boolean => item.id === 2))
  }
  assert.equal(queue.length, 0)
})
