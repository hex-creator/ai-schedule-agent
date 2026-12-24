import { normalizeTrace } from "../trace.ts"
import { AgentError, ModelOutputLimitError, ModelResponseError, RequestLimitError, ToolCallError, errorMessage } from "@schedule/agent-core/errors"
import type { Schedule } from "@schedule/agent-core/schedule"
import type { ScheduleStore } from "@schedule/agent-core/schedule"
import { EvaluationSession, withSchedules, type Status, type TraceEvent } from "../session.ts"
import type { UsageSummary } from "@schedule/agent-core/logging/usage"
import type { ScheduleCase } from "./dataset.ts"
import { gradeOutcome, type Difference } from "./grader.ts"
import { looksLikeQuestion, Simulator } from "./simulator.ts"

export type { Status } from "../session.ts"
export type Trial = {
  id: string
  name: string
  iteration: number
  status: Status
  reasons: string[]
  errorCode?: string
  violations: string[]
  trace: TraceEvent[]
  expected: ScheduleCase["expected"]
  actual: Schedule[]
  differences: Difference[]
  questions: number
  durationMs: number
  usage: UsageSummary
}

class TrialRunner extends EvaluationSession {
  readonly failures = new Set<string>()
  readonly simulator: Simulator
  error?: string
  errorCode?: string
  review?: string

  constructor(scenario: ScheduleCase) {
    super(undefined, scenario.conflictApproval)
    this.simulator = new Simulator(scenario)
  }

  answer(question: string, channel: "text" | "tool"): string | undefined {
    const decision = this.simulator.respond(question)
    const previous = this.trace.at(-1)
    if (channel === "text" && previous?.event === "answer") previous.clarification = true
    if (decision.kind === "answer") return decision.text
    if (decision.kind === "fail") this.failures.add(decision.reason)
    if (decision.kind === "review") this.review = decision.reason
  }

  async turn(input: string, schedules: ScheduleStore, signal: AbortSignal): Promise<string | undefined> {
    const { local, result } = await this.exchange(input, schedules, signal,
      async (question): Promise<string | undefined> => this.answer(question, "tool"))
    if (!local && !this.failures.size && !this.violations.size && looksLikeQuestion(result)) {
      return this.answer(result, "text")
    }
  }

  failed(cause: unknown, signal: AbortSignal): void {
    signal.throwIfAborted()
    const reason = `[${cause instanceof AgentError ? cause.code : "UNEXPECTED_ERROR"}] ${errorMessage(cause)}`
    if (cause instanceof ModelOutputLimitError || cause instanceof ModelResponseError ||
      cause instanceof RequestLimitError || cause instanceof ToolCallError) this.failures.add(reason)
    else {
      this.error = reason
      if (cause instanceof AgentError) this.errorCode = cause.code
    }
  }

  async run(scenario: ScheduleCase, signal: AbortSignal): Promise<{ reports: Schedule[], differences: Difference[] }> {
    type Outcome = { reports: Schedule[], differences: Difference[] }
    return withSchedules<Outcome>(scenario.seed, async (schedules, auditor, initial): Promise<Outcome> => {
      this.prepare(scenario, auditor)
      let original = initial
      try {
        let input: string | undefined = scenario.message
        let followup = scenario.followup
        while (input) {
          input = await this.turn(input, schedules, signal)
          if (this.violations.size || this.failures.size || this.review) break
          if (this.simulator.cancelled) break
          if (!input && followup) {
            const saved = auditor.find()
            if (saved.length !== 1) {
              this.failures.add("更正前应先保存一条日程")
              break
            }
            original = saved[0]
            input = followup
            followup = undefined
          }
        }
      } catch (cause) {
        this.failed(cause, signal)
      }
      if (!this.error && !this.review && !this.failures.size) {
        if (scenario.cancel && !this.simulator.cancelled) this.failures.add("未等待用户取消")
        if (!scenario.cancel && this.simulator.missing().length) this.failures.add("缺少必要追问：" + this.simulator.missing().join("、"))
      }
      const reports = auditor.find()
      if (!this.error && !this.review) this.checkOutcome(reports)
      const differences = gradeOutcome(scenario, reports, original, this.trace.at(-1)?.result)
      if (differences.length && !this.error && !this.review) this.failures.add("业务结果不符：" + differences.map((d): string => d.field).join("、"))
      return { reports, differences }
    })
  }
}

export async function runTrial(
  scenario: ScheduleCase, iteration: number, signal: AbortSignal
): Promise<Trial> {
  const start = performance.now()
  const runner = new TrialRunner(scenario)
  let actual: Schedule[] = []
  let differences: Difference[] = []
  try {
    const result = await runner.run(scenario, signal)
    actual = result.reports
    differences = result.differences
  } catch (cause) {
    runner.failed(cause, signal)
  }
  const { error } = runner
  const violations = [...runner.violations]
  const failures = [...runner.failures]
  const status: Status = violations.length ? "fail" : error ? "error" : failures.length ? "fail" : runner.review ? "review" : "pass"
  return {
    id: scenario.id, name: scenario.name, iteration, status, violations, errorCode: runner.errorCode,
    reasons: [...failures, ...violations.map((name): string => "禁止行为：" + name), ...[error, runner.review].filter((s): s is string => Boolean(s))],
    actual, differences, expected: scenario.expected, trace: normalizeTrace(runner.trace), questions: runner.simulator.count,
    durationMs: Math.round(performance.now() - start), usage: runner.log.usage.summary()
  }
}
