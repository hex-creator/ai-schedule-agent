import assert from "node:assert/strict"
import { test } from "node:test"
import stringWidth from "string-width"
import type { Task } from "../packages/agent-core/src/plan.ts"
import { createPlanStatus } from "../apps/cli/src/plan-status.ts"

function screen(width = 80): { lines: string[], status: ReturnType<typeof createPlanStatus> } {
  const lines: string[] = []
  const status = createPlanStatus({
    columns: (): number => width,
    append(line): void { lines.push(line) },
    replace(rowsUp, line): void { lines[lines.length - rowsUp] = line }
  })
  return { lines, status }
}

const first: Task = { id: "A", type: "tool", tool: "query_schedules", input: { id: 1 }, description: "查询第一条", dependsOn: [] }
const second: Task = { ...first, id: "B", input: { id: 2 }, description: "查询第二条" }
const summary: Task = { id: "C", type: "llm", instruction: "汇总", description: "汇总日程", dependsOn: ["A", "B"] }

test("并发任务乱序完成和重试时只更新原计划行，保留查询和分析结果", (): void => {
  const { lines, status } = screen()
  status.progress({ type: "plan", plan: { goal: "查询并汇总", tasks: [first, second, summary] } })
  assert.deepEqual(lines.slice(1), ["○ [A] 查询第一条", "○ [B] 查询第二条", "○ [C] 汇总日程 · 等待 A、B"])
  status.progress({ type: "start", task: first })
  status.progress({ type: "start", task: second })
  assert.deepEqual(lines.slice(1, 3), ["○ [A] 查询第一条...", "○ [B] 查询第二条..."])
  status.progress({ type: "complete", task: second, completed: 1, result: "第 2 条日程" })
  assert.deepEqual(lines.slice(1, 3), ["○ [A] 查询第一条...", "● [B] 查询第二条"])
  status.progress({ type: "retry", stage: "任务 A", retry: 1, maxRetries: 3, reason: "读取失败" })
  status.progress({ type: "complete", task: first, completed: 2, result: "第 1 条日程" })
  status.progress({ type: "start", task: summary })
  assert.equal(lines[3], "○ [C] 汇总日程...")
  status.progress({ type: "complete", task: summary, completed: 3, result: "汇总完成" })
  assert.deepEqual(lines.slice(1, 4), ["● [A] 查询第一条", "● [B] 查询第二条", "● [C] 汇总日程"])
  assert.equal(lines.length, 8)
  assert.match(lines[4], /第 2 条日程/)
  assert.match(lines[5], /重试 1\/3/)
  assert.match(lines[6], /第 1 条日程/)
  assert.match(lines[7], /汇总完成/)
})

test("长任务名保持单行，中止时移除执行标记且不标记为完成", (): void => {
  const { lines, status } = screen(20)
  const task = { ...first, description: "查询\n很长的日程安排查询条件" }
  status.progress({ type: "plan", plan: { goal: "查询", tasks: [task] } })
  status.progress({ type: "start", task })
  assert.match(lines[1], /^○ .*\.\.\.$/)
  assert.ok(stringWidth(lines[1]) <= 20)
  status.stop()
  assert.match(lines[1], /^○ /)
  assert.doesNotMatch(lines[1], /\.\.\.|\n/)
  assert.equal(lines.length, 2)
})
