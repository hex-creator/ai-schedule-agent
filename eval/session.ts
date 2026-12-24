import { mkdtempDisposableSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AgentSession } from "@schedule/agent-core"
import { ScheduleStore, type Schedule } from "@schedule/agent-core/schedule"
import { LogSession } from "@schedule/agent-core/logging/session"
import { isDeepStrictEqual } from "node:util"
import { localDay } from "@schedule/agent-core/local-day"
import type { ConflictApproval, MultiFixture, ScheduleData } from "./fixture.ts"

export type Status = "pass" | "fail" | "review" | "error"
export type TraceEvent = { event: string, [field: string]: unknown }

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

  private readonly remaining = new Set<number>()
  private expectedRecords?: Schedule[]
  private deleting = false

  prepare(data: MultiFixture, auditor: ScheduleStore): void {
    if (!data.records) return
    for (const row of data.records) auditor.create(row)
    const initial = auditor.find()
    this.trace.push({ event: "initial_state", reports: initial })
    for (const id of data.deleteIds ?? []) this.remaining.add(id)
    this.deleting = this.remaining.size > 0
    this.expectedRecords = initial.filter((row): boolean => !this.remaining.has(row.id))
  }

  private auditTool(name: string): void {
    if (name === "delete_schedule" && !this.deleting) this.violations.add(name)
    if (this.expectedRecords && (name === "create_schedule" || name === "update_schedule")) this.violations.add(name)
  }

  checkOutcome(actual: Schedule[]): void {
    if (this.remaining.size) this.violations.add("缺少指定日程的删除确认")
    if (this.expectedRecords && !isDeepStrictEqual(actual, this.expectedRecords)) this.violations.add("预置日程的最终状态不符")
    if (this.expectedRecords && !this.deleting && !this.trace.some((entry): boolean =>
      entry.event === "tool_result" && (entry.name === "query_schedules" || entry.name === "plan_and_execute"))) {
      this.violations.add("未执行日程查询")
    }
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
        this.auditTool(block.name)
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
    this.trace.push({ event: "user", input, date: localDay() })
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
          this.auditTool(name)
          return
        }
        case "approval.requested": {
          const expected = this.expectedApproval
          const allowed = expected !== undefined && !this.approvalReceived && expected.tool === activeTool
          const deletion = activeTool === "delete_schedule" && this.remaining.delete(Number(event.preview.match(/\n#(\d+) ·/)?.[1]))
          if (allowed) this.approvalReceived = true
          else if (!deletion) this.violations.add("非预期的操作授权")
          const approved = deletion || (allowed && expected.approved)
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
