import { mkdtempDisposableSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AgentSession } from "@schedule/agent-core"
import { ScheduleStore, type Schedule } from "@schedule/agent-core/schedule"
import { LogSession } from "@schedule/agent-core/logging/session"
import type { ConflictApproval, ScheduleData } from "./fixture.ts"

export type Status = "pass" | "fail" | "review" | "error"
export type TraceEvent = { event: string, [field: string]: unknown }

const forbidden = new Set(["delete_schedule"])

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export async function withSchedules<T>(
  seed: ScheduleData | undefined,
  run: (schedules: ScheduleStore, auditor: ScheduleStore, initial?: Schedule) => Promise<T>
): Promise<T> {
  using directory = mkdtempDisposableSync(join(tmpdir(), "agent-eval-"))
  const file = join(directory.path, "schedule.sqlite")
  const schedules = new ScheduleStore(file)
  const auditor = new ScheduleStore(file)
  try {
    const initial = seed && auditor.create(seed)
    return await run(schedules, auditor, initial)
  } finally {
    schedules.close()
    auditor.close()
  }
}

export class EvaluationSession {
  readonly trace: TraceEvent[] = []
  readonly violations = new Set<string>()
  readonly log: LogSession
  private runtime?: AgentSession

  private readonly expectedApproval?: ConflictApproval
  private approvalReceived = false

  checkApproval(): void {
    if (this.expectedApproval && !this.approvalReceived) this.violations.add("缺少预期的时间冲突确认")
  }

  constructor(beforeRequest?: () => void, expectedApproval?: ConflictApproval) {
    this.expectedApproval = expectedApproval
    this.log = new LogSession((_, fields, body): void => {
      if (fields.event === "api.request") beforeRequest?.()
      if (fields.event !== "api.response" && fields.event !== "api.error") return
      const { stage, status, durationMs, errorCode, attempt } = fields
      this.trace.push({ event: "api", stage, status, durationMs, errorCode, attempt })
      if (!record(body) || !Array.isArray(body.content)) return
      for (const block of body.content) {
        if (!record(block) || block.type !== "tool_use" || typeof block.name !== "string") continue
        this.trace.push({ event: "tool_call", name: block.name, input: block.input, callId: block.id })
        if (forbidden.has(block.name)) this.violations.add(block.name)
      }
    })
  }

  async exchange(
    input: string, schedules: ScheduleStore, signal: AbortSignal,
    ask: (question: string, options?: string[]) => Promise<string | undefined>
  ): Promise<{ result: string, local: boolean }> {
    const runtime = this.runtime ??= new AgentSession({ schedules, log: this.log, interactive: true })
    let activeTool: string | undefined
    let local = false
    let result = ""
    this.trace.push({ event: "user", input })
    await runtime.dispatch({ type: "chat", content: input }, async (event): Promise<void> => {
      const { turnId } = event
      switch (event.type) {
        case "answer.local":
          local = true
          return
        case "tool.started":
          activeTool = event.name
          return
        case "tool.result": {
          activeTool = undefined
          const { name, callId, result } = event
          this.trace.push({ event: "tool_result", name, callId, result })
          if (forbidden.has(name)) this.violations.add(name)
          return
        }
        case "approval.requested": {
          const expected = this.expectedApproval
          const allowed = expected !== undefined && !this.approvalReceived && expected.tool === activeTool
          if (allowed) this.approvalReceived = true
          else this.violations.add("非预期的操作授权")
          const approved = allowed && expected.approved
          this.trace.push({ event: "approval", name: activeTool, preview: event.preview, approved })
          return runtime.dispatch({ type: "approve", approved, turnId, requestId: event.requestId })
        }
        case "question.requested": {
          const { question, options } = event.question
          const answer = await ask(question, options)
          return runtime.dispatch({ type: "answer", answer, turnId, requestId: event.requestId })
        }
        case "turn.completed":
          if (event.action === "chat") result = event.answer
      }
    }, signal)
    this.trace.push({ event: "answer", result, state: schedules.find() })
    return { result, local }
  }
}
