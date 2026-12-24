import { ConfigurationError, ContextBudgetError, EvaluationBudgetError, errorMessage, RetryExhaustedError, SchedulingError } from "./errors.ts"
import type { Plan, Task } from "./plan.ts"

export const maxRetries = 3
const concurrency = 3

export type TaskResult = { id: string, description: string, result: string }

import type { Progress } from "@schedule/protocol"
export type { Progress, PlanEvent } from "@schedule/protocol"

export async function withRetries<T>(
  stage: string,
  signal: AbortSignal,
  progress: Progress,
  run: (attempt: number) => Promise<T>
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    try {
      const result = await run(attempt)
      signal.throwIfAborted()
      return result
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof EvaluationBudgetError || error instanceof ContextBudgetError || error instanceof ConfigurationError) throw error
      if (attempt === maxRetries) {
        throw new RetryExhaustedError(stage, maxRetries, error)
      }
      progress({ type: "retry", stage, retry: attempt + 1, maxRetries, reason: errorMessage(error) })
    }
  }
}

type Executor = (task: Task, inputs: TaskResult[], signal: AbortSignal, attempt: number) => Promise<string>

export async function executePlan(plan: Plan, execute: Executor, signal: AbortSignal, progress: Progress): Promise<TaskResult[]> {
  const controller = new AbortController()
  const active = AbortSignal.any([signal, controller.signal])
  const remaining = new Set(plan.tasks)
  const running = new Map<string, Promise<void>>()
  const completed = new Map<string, TaskResult>()

  async function run(task: Task): Promise<void> {
    const inputs = task.dependsOn.map((id): TaskResult => completed.get(id)!)
    progress({ type: "start", task })
    const result = await withRetries<string>(`任务 ${task.id}`, active, progress, (attempt): Promise<string> =>
      execute(task, inputs, active, attempt)
    )
    active.throwIfAborted()
    completed.set(task.id, { id: task.id, description: task.description, result })
    progress({ type: "complete", task, result, completed: completed.size })
  }

  signal.throwIfAborted()
  progress({ type: "plan", plan })
  try {
    while (remaining.size || running.size) {
      active.throwIfAborted()
      for (const task of remaining) {
        if (running.size >= concurrency) break
        if (!task.dependsOn.every((id): boolean => completed.has(id))) continue
        remaining.delete(task)
        const work = run(task).catch((error: unknown): void => controller.abort(error))
        running.set(task.id, work.finally((): void => { running.delete(task.id) }))
      }
      if (!running.size) throw new SchedulingError("没有可执行的任务。")
      await Promise.race(running.values())
      active.throwIfAborted()
    }
    return plan.tasks.map((task): TaskResult => completed.get(task.id)!)
  } finally {
    controller.abort()
    await Promise.allSettled(running.values())
  }
}
