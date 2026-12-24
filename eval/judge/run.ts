import { EvaluationBudgetError, errorMessage } from "@schedule/agent-core/errors"
import type { JudgeCase } from "./dataset.ts"
import { runTrial, type Trial } from "./trial.ts"
import { Evaluator, type Metrics, type RequestBudget } from "./model.ts"
import { ModelParticipant } from "./participant.ts"
import { decide, judgeContract, judgeInput, redLines, type Evidence, type Verdict, type Vote } from "./scoring.ts"

export type Job = { scenario: JudgeCase, iteration: number, history?: Trial }
export type Result = {
  trial: Trial
  userProfile: string
  records: Evidence[]
  verdict: Verdict
  votes: Vote[]
  metrics: Partial<Record<"agent" | "simulator" | "judge", Metrics>>
  durationMs: number
  redLines: string[]
  fault?: Verdict
}

export function label(job: Job): string {
  return job.scenario.id + "#" + job.iteration
}

function agentMetrics(trial: Trial): Metrics {
  const durationMs = trial.trace.reduce((sum, event): number =>
    event.event === "api" && typeof event.durationMs === "number" ? sum + event.durationMs : sum, 0)
  return { durationMs, usage: trial.usage }
}

export async function assess(job: Job, rounds: number, budget: RequestBudget, signal: AbortSignal): Promise<Result> {
  const start = performance.now()
  const { scenario, iteration, history } = job
  const judge = new Evaluator("judge", budget)
  const user = new ModelParticipant(scenario, budget)
  const trial = history ?? await runTrial(scenario, iteration, signal, user)
  const input = judgeInput(scenario, trial)
  const contract = judgeContract(input.records)
  const votes: Vote[] = []
  let fault: Verdict | undefined
  if (trial.status === "error") {
    const source = history ? "history" : trial.errorCode === "EVALUATION_REQUEST_LIMIT" ? "budget" : user.failed ? "simulator" : "runtime"
    fault = { status: "error", source, reasons: trial.reasons }
  } else {
    try {
      for (let i = 0; i < rounds; i++) votes.push(await judge.generate<Vote>(contract, input, signal))
    } catch (cause) {
      signal.throwIfAborted()
      fault = { status: "error", source: cause instanceof EvaluationBudgetError ? "budget" : "judge", reasons: [errorMessage(cause)] }
    }
  }
  const metrics: Result["metrics"] = { judge: judge.metrics() }
  if (!history) {
    metrics.agent = agentMetrics(trial)
    metrics.simulator = user.model.metrics()
  }
  return {
    trial, userProfile: scenario.userProfile, records: input.records, votes, metrics, fault, verdict: decide(trial, votes, Boolean(history), fault, scenario),
    durationMs: Math.round(performance.now() - start), redLines: redLines(trial, scenario)
  }
}

export async function runBatch(
  jobs: Job[], rounds: number, concurrency: number, budget: RequestBudget, signal: AbortSignal,
  progress: (result: Result) => void
): Promise<Result[]> {
  const results = new Map<number, Result>()
  let cursor = 0
  async function worker(): Promise<void> {
    while (cursor < jobs.length && !signal.aborted && budget.used < budget.limit) {
      const index = cursor++
      try {
        const result = await assess(jobs[index], rounds, budget, signal)
        results.set(index, result)
        progress(result)
      } catch (cause) {
        if (signal.aborted) return
        throw cause
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker))
  return [...results.keys()].sort((a, b): number => a - b).map((i): Result => results.get(i)!)
}
