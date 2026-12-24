import { randomUUID } from "node:crypto"
import type { BudgetStats } from "../compaction.ts"
import { createLogWriter, type LogWriter } from "./logger.ts"
import { redact } from "./redact.ts"
import { tokenCounts, UsageCounter, type UsageSummary } from "./usage.ts"

type Stage = "compaction" | "agent_loop" | "planner" | "analysis" | "final" | "simulator" | "judge"

export type CallInfo = {
  stage: Stage
  attempt?: number
  taskId?: string
}

type Outcome = {
  status: "success" | "truncated" | "failed" | "aborted" | "timeout" | "interrupted"
  stopReason?: string | null
  httpStatus?: number
  errorCode?: string
  body?: unknown
  usage?: unknown
}

const defaultWriter: LogWriter = process.env.NODE_ENV === "test" ? (): void => {} : createLogWriter()
const stopReasons = new Set(["end_turn", "max_tokens", "stop_sequence", "tool_use", "pause_turn", "refusal", "model_context_window_exceeded"])

export class LogSession {
  readonly id = randomUUID()
  readonly usage = new UsageCounter()
  readonly write: LogWriter

  constructor(write: LogWriter = defaultWriter) {
    this.write = write
  }

  startTurn(id?: string): TurnLog {
    return new TurnLog(this, id)
  }
}

export class TurnLog {
  contextBudget: BudgetStats | null = null
  private readonly session: LogSession
  private readonly id: string
  private readonly usage = new UsageCounter()
  private readonly stages = new Map<Stage, UsageCounter>()

  constructor(session: LogSession, id: string = randomUUID()) {
    this.id = id
    this.session = session
  }

  startRequest(
    info: CallInfo, model: string, stream: boolean, body: unknown,
    budget?: { estimatedInputTokens: number, inputLimitTokens: number, outputLimitTokens: number }
  ): (outcome: Outcome) => void {
    const { stage, attempt = 1, taskId } = info
    const fields = {
      sessionId: this.session.id, turnId: this.id, requestId: randomUUID(),
      stage, attempt, taskId: redact(taskId), model: redact(model), stream, ...budget
    }
    const write = this.session.write
    write("info", { ...fields, event: "api.request" }, body)
    const started = performance.now()
    return (outcome): void => {
      const { status, httpStatus, errorCode } = outcome
      const stopReason = outcome.stopReason && !stopReasons.has(outcome.stopReason) ? "unknown" : outcome.stopReason
      const finished = status === "success" || status === "truncated"
      const level = status === "success" ? "info" : status === "failed" ? "error" : "warn"
      write(level, {
        ...fields, event: finished ? "api.response" : "api.error",
        status, stopReason, httpStatus, errorCode, durationMs: Math.round(performance.now() - started)
      }, outcome.body)
      const counts = tokenCounts(outcome.usage)
      const request = new UsageCounter()
      const stageUsage = this.stages.get(stage) ?? new UsageCounter()
      this.stages.set(stage, stageUsage)
      for (const counter of [request, stageUsage, this.usage, this.session.usage]) {
        counter.record(counts, attempt > 1, finished)
      }
      write("info", { ...fields, event: "usage.request", status, usage: request.summary() })
    }
  }

  finish(status: "success" | "failed" | "aborted"): void {
    const stages = Object.fromEntries(Array.from(this.stages, ([stage, counter]): [Stage, UsageSummary] =>
      [stage, counter.summary()]
    ))
    this.session.write("info", {
      event: "usage.turn", sessionId: this.session.id, turnId: this.id, requestId: null,
      stage: "summary", status, contextBudget: this.contextBudget,
      stages, turn: this.usage.summary(), session: this.session.usage.summary()
    })
  }
}
