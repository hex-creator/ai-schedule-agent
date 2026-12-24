import type { Task, PlanEvent, Progress } from "@schedule/protocol"
import { formatToolStatus, shorten, singleLine } from "./tool-status.ts"

type PlanOutput = {
  columns(): number
  append(line: string): void
  replace?(rowsUp: number, line: string): void
}

type TaskState = "pending" | "running" | "completed" | "stopped"

function taskLine(task: Task, state: TaskState, width: number): string {
  const marker = state === "completed" ? "●" : "○"
  const after = state === "pending" && task.dependsOn.length ? ` · 等待 ${task.dependsOn.join("、")}` : ""
  const label = singleLine(`${marker} [${task.id}] ${task.description}${after}`)
  if (state === "running") return shorten(label + "...", width)
  return shorten(label, width).replace(/\.\.\.$/, "…")
}

export function createPlanStatus(output: PlanOutput): { progress: Progress, stop(): void } {
  const rows = new Map<string, number>()
  const running = new Map<string, Task>()
  let nextRow = 0

  function append(line: string): void {
    output.append(shorten(singleLine(line), output.columns()))
    nextRow++
  }

  function update(task: Task, state: TaskState): void {
    const line = taskLine(task, state, output.columns())
    const row = rows.get(task.id)
    if (row !== undefined) output.replace?.(nextRow - row, line)
    else if (state === "completed") append(line)
  }

  function progress(event: PlanEvent): void {
    if (event.type === "plan") {
      append(`● 执行计划（${event.plan.tasks.length} 项） ${event.plan.goal}`)
      if (!output.replace) return
      for (const task of event.plan.tasks) {
        rows.set(task.id, nextRow)
        append(taskLine(task, "pending", output.columns()))
      }
    } else if (event.type === "start") {
      running.set(event.task.id, event.task)
      update(event.task, "running")
    } else if (event.type === "complete") {
      const { task, result } = event
      running.delete(task.id)
      update(task, "completed")
      if (task.type === "tool") append(formatToolStatus(task.tool, task.input, result, output.columns()))
      else append(`● 分析结果  ${result}`)
    } else {
      append(`↻ ${event.stage} 重试 ${event.retry}/${event.maxRetries} · ${event.reason}`)
    }
  }

  function stop(): void {
    for (const task of running.values()) update(task, "stopped")
    running.clear()
  }

  return { progress, stop }
}
