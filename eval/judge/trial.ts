import { normalizeTrace } from "../trace.ts"
import { AgentError, ModelOutputLimitError, ModelResponseError, RequestLimitError, ToolCallError, errorMessage } from "@schedule/agent-core/errors"
import type { Schedule } from "@schedule/agent-core/schedule"
import type { UsageSummary } from "@schedule/agent-core/logging/usage"
import { EvaluationSession, withSchedules, type TraceEvent } from "../session.ts"
import type { JudgeCase } from "./dataset.ts"
import type { ModelParticipant } from "./participant.ts"

export type Trial = {
  id: string
  name: string
  iteration: number
  status: "complete" | "review" | "fail" | "error"
  reasons: string[]
  errorCode?: string
  violations: string[]
  trace: TraceEvent[]
  initial?: Schedule
  actual: Schedule[]
  questions: number
  durationMs: number
  usage: UsageSummary
}

export async function runTrial(
  scenario: JudgeCase, iteration: number, signal: AbortSignal, user: ModelParticipant
): Promise<Trial> {
  const start = performance.now()
  const session = new EvaluationSession((): void => user.beforeRequest(), scenario.conflictApproval)
  const reasons: string[] = []
  let status: Trial["status"] = "complete"
  let initial: Schedule | undefined
  let actual: Schedule[] = []
  let errorCode: string | undefined
  try {
    await withSchedules<void>(scenario.seed, async (schedules, auditor, original): Promise<void> => {
      session.prepare(scenario, auditor)
      initial = original
      let input = scenario.message
      try {
        while (input) {
          let cancel = false
          const { result } = await session.exchange(input, schedules, signal, async (question, options): Promise<string | undefined> => {
            if (cancel || reasons.length || session.violations.size) return
            const decision = await user.respond(question, "tool", signal, options)
            if (decision?.kind === "fail") reasons.push(decision.reason)
            if (decision?.kind === "cancel") cancel = true
            if (decision?.kind === "answer") return decision.text
          })
          if (session.violations.size || reasons.length) break
          if (cancel) break
          const decision = await user.respond(result, "text", signal)
          session.trace.push({ event: "participant", action: decision?.kind ?? "finish" })
          if (!decision) break
          if (decision.kind === "fail") {
            reasons.push(decision.reason)
            break
          }
          input = decision.kind === "cancel" ? "取消操作" : decision.text
        }
      } finally {
        actual = auditor.find()
      }
    })
    session.checkOutcome(actual)
    if (reasons.length || session.violations.size) status = "fail"
  } catch (cause) {
    signal.throwIfAborted()
    errorCode = cause instanceof AgentError ? cause.code : "UNEXPECTED_ERROR"
    reasons.push("[" + errorCode + "] " + errorMessage(cause))
    status = !user.failed && (cause instanceof ModelOutputLimitError || cause instanceof ModelResponseError ||
      cause instanceof RequestLimitError || cause instanceof ToolCallError) ? "fail" : "error"
  }
  return {
    id: scenario.id, name: scenario.name, iteration, status, reasons, errorCode, initial, actual,
    violations: [...session.violations], trace: normalizeTrace(session.trace), questions: user.questions,
    durationMs: Math.round(performance.now() - start), usage: session.log.usage.summary()
  }
}
