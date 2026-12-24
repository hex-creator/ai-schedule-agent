import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate, setTimeout } from "node:timers/promises"
import { executePlan, type PlanEvent } from "../packages/agent-core/src/scheduler.ts"
import type { Task } from "../packages/agent-core/src/plan.ts"
import { AgentError, ScheduleStorageError, RetryExhaustedError, SchedulingError } from "../packages/agent-core/src/errors.ts"

function query(id: string, dependsOn: string[] = []): Task {
  return { id, description: id, type: "tool", tool: "query_schedules", input: {}, dependsOn }
}

test("并发上限为 3，空出位置立即启动就绪任务，结果按计划顺序返回", async (): Promise<void> => {
  const tasks = [query("A"), query("B"), query("C"), query("D"), query("E", ["D", "C"])]
  const started: string[] = []
  const gate = Promise.withResolvers<void>()
  const pending = executePlan({ goal: "查询", tasks }, async (task, inputs): Promise<string> => {
    started.push(task.id)
    if (task.id === "A" || task.id === "B") await gate.promise
    if (task.id === "E") assert.deepEqual(inputs.map((item): string => item.result), ["D", "C"])
    return task.id
  }, new AbortController().signal, (): void => {})
  assert.deepEqual(started, ["A", "B", "C"])
  await setImmediate()
  assert.deepEqual(started, ["A", "B", "C", "D", "E"])
  gate.resolve()
  assert.deepEqual((await pending).map((item): string => item.id), started)
})

test("按依赖逐条输出，工具只重试失败项，未找到日程也能继续", async (): Promise<void> => {
  const tasks = [query("B", ["A"]), query("A")]
  const events: string[] = []
  await executePlan({ goal: "依次查询", tasks }, async (task, inputs, _signal, attempt): Promise<string> => {
    if (task.id === "B") assert.equal(inputs[0].result, "未找到第 9 条。")
    if (task.id === "A" && attempt < 3) throw new ScheduleStorageError("读取异常")
    return "未找到第 9 条。"
  }, new AbortController().signal, (event): void => {
    if (event.type === "retry") events.push(String(event.retry))
    if (event.type === "start" || event.type === "complete") events.push(event.type + event.task.id)
  })
  assert.deepEqual(events, ["startA", "1", "2", "3", "completeA", "startB", "completeB"])
})

test("重试 3 次仍失败时中止其他任务，不运行下游任务", async (): Promise<void> => {
  const tasks = [query("A"), query("B"), query("C", ["A"])]
  const attempts: string[] = []
  const failure = new ScheduleStorageError("读取失败")
  let stopped = false
  await assert.rejects(executePlan({ goal: "查询", tasks }, async (task, _, signal): Promise<never> => {
    attempts.push(task.id)
    if (task.id === "B") {
      try {
        await setTimeout(5000, undefined, { signal })
      } finally {
        stopped = signal.aborted
      }
    }
    throw failure
  }, new AbortController().signal, (): void => {}), (error: unknown): boolean => {
    assert.ok(error instanceof AgentError)
    assert.ok(error instanceof RetryExhaustedError)
    assert.equal(error.code, "RETRIES_EXHAUSTED")
    assert.equal(error.stage, "任务 A")
    assert.equal(error.retries, 3)
    assert.equal(error.cause, failure)
    assert.match(error.message, /任务 A 重试 3 次后仍失败/)
    return true
  })
  assert.equal(stopped, true)
  assert.deepEqual(attempts, ["A", "B", "A", "A", "A"])
})

test("用户中止后不重试，不显示任务完成", async (): Promise<void> => {
  const controller = new AbortController()
  const events: PlanEvent[] = []
  await assert.rejects(executePlan({ goal: "取消", tasks: [query("A")] }, async (): Promise<never> => {
    controller.abort()
    throw new ScheduleStorageError("中止时读取失败")
  }, controller.signal, (e): void => { events.push(e) }), { name: "AbortError" })
  assert.deepEqual(events.map((e): PlanEvent["type"] => e.type), ["plan", "start"])
})

test("没有可执行任务时报告调度异常", async (): Promise<void> => {
  const tasks = [query("A", ["B"])]
  await assert.rejects(
    executePlan({ goal: "查询", tasks }, async (): Promise<string> => "未执行", new AbortController().signal, (): void => {}),
    SchedulingError
  )
})
