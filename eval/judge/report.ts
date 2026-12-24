import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { EvaluationConfigError } from "@schedule/agent-core/errors"
import type { Status } from "../session.ts"
import type { Prior } from "./history.ts"
import { sanitized } from "./model.ts"
import { userPrompt } from "./participant.ts"
import { label, type Job, type Result } from "./run.ts"
import { dimensions, rubric, titles, voteSchema, type Verdict } from "./scoring.ts"
import { render } from "./html.ts"

export const labels: Record<Status, string> = { pass: "通过", fail: "失败", review: "待复核", error: "运行错误" }
export const sources: Record<Verdict["source"], string> = {
  none: "无", judge: "裁判", simulator: "模拟用户", runtime: "运行环境", history: "历史轨迹", agent: "Agent", budget: "请求上限"
}
export const roles = ["agent", "simulator", "judge"] as const
export type Metadata = {
  mode: "replay" | "live", model: string, simulator: string, judge: string,
  commit: string, dirty: boolean, datasetVersion: string, sourceCommit?: string, sourceDatasetVersion?: string,
  rounds: number, repeat: number, concurrency: number, maxRequests: number
}

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

export const rubricVersion = digest(JSON.stringify([rubric, voteSchema, "min3-median-spread2-v2"]))

function rates(statuses: Status[]): string {
  return statuses.filter((item): boolean => item === "pass").length + "/" + statuses.length
}

function comparison(before: Prior, results: Result[], version: string): string[] {
  const lines: string[] = []
  if (before.rubricVersion !== rubricVersion) lines.push("评分标准已变更，建议按当前标准重新评分。")
  if (before.datasetVersion !== version) lines.push("数据集版本不同，请核对案例。")
  const common = new Set(results.map((result): string => result.trial.id))
  for (const id of common) {
    const previous = before.results.filter((r): boolean => r.trial.id === id)
    if (!previous.length) continue
    const after = results.filter((r): boolean => r.trial.id === id)
    lines.push(id + "  " + rates(previous.map((r): Status => r.verdict.status)) + " → " + rates(after.map((r): Status => r.verdict.status)))
  }
  return lines
}

export function checkComparison(before: Prior, jobs: Job[]): void {
  const ids = new Set(jobs.map((job): string => job.scenario.id))
  if (!before.results.some((row): boolean => ids.has(row.trial.id))) throw new EvaluationConfigError("对比报告没有相同案例。")
}

export function build(
  metadata: Metadata, jobs: Job[], results: Result[], used: number, agentPromptVersion: string, before?: Prior
): {
  schema: "judge/3", createdAt: string, rubricVersion: string, agentPromptVersion: string, simulatorPromptVersion: string,
  results: Result[], comparison: string[], baseline?: string, summary: {
    planned: number, completed: number, faults: number, unfinished: string[], requests: number, redLines: number, passRate: number | null,
    counts: Record<Status, number>, roles: { role: typeof roles[number], requests: number, knownTokens: number,
      incompleteRequests: number, durationMs: number, retries: number }[]
  }
} & Metadata {
  const counts = { pass: 0, fail: 0, review: 0, error: 0 }
  const complete = new Set<string>()
  for (const result of results) {
    counts[result.verdict.status]++
    if (result.fault?.source !== "budget") complete.add(result.trial.id + "#" + result.trial.iteration)
  }
  const usage = roles.map((role): { role: typeof roles[number], requests: number, knownTokens: number,
    incompleteRequests: number, durationMs: number, retries: number } => {
    const total = { role, requests: 0, knownTokens: 0, incompleteRequests: 0, durationMs: 0, retries: 0 }
    for (const result of results) {
      const metrics = result.metrics[role]
      if (!metrics) continue
      total.durationMs += metrics.durationMs
      total.requests += metrics.usage.requests
      total.knownTokens += metrics.usage.knownTokens
      total.incompleteRequests += metrics.usage.incompleteRequests
      total.retries += metrics.usage.retries
    }
    return total
  })
  return {
    schema: "judge/3", ...metadata, createdAt: new Date().toISOString(), rubricVersion,
    agentPromptVersion, simulatorPromptVersion: digest(userPrompt), results,
    comparison: before ? comparison(before, results, metadata.datasetVersion) : [], baseline: before?.createdAt,
    summary: {
      faults: results.filter((row): boolean => Boolean(row.fault)).length,
      planned: jobs.length, completed: complete.size, unfinished: jobs.map(label).filter((key): boolean => !complete.has(key)),
      requests: used, redLines: results.filter((result): boolean => result.redLines.length > 0).length,
      passRate: results.length ? counts.pass / results.length : null, counts, roles: usage
    }
  }
}

export type JudgeReport = ReturnType<typeof build>

export function line(result: Result): string {
  const { trial, verdict, redLines, fault } = result
  const scores = dimensions.map((key): string => titles[key] + " " + (verdict.scores?.[key] ?? "—")).join("  ")
  const issue = fault && verdict !== fault ? "  同时发生运行错误 " + fault.reasons.join("，") : ""
  return (redLines.length ? "【红线】" : "") + trial.id + " #" + trial.iteration + "  " + labels[verdict.status] +
    "  " + scores + "  " + sources[verdict.source] + "  " + verdict.reasons.join("，") + issue
}

export function save(report: JudgeReport, directory: string): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, "judge-" + report.createdAt.replaceAll(":", "-") + "-" + randomUUID().slice(0, 8))
  const options = { flag: "wx", mode: 0o600 }
  const json = sanitized(report)
  const safe: unknown = JSON.parse(json)
  writeFileSync(file + ".json", JSON.stringify(safe, null, 2) + "\n", options)
  const reviews = report.results.filter((row): boolean => row.verdict.status === "review")
  writeFileSync(file + ".review.jsonl", reviews.map((row): string => sanitized(row) + "\n").join(""), options)
  writeFileSync(file + ".html", render(report), options)
  return file
}
