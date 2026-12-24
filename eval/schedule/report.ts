import { Ajv } from "ajv"
import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { EvaluationConfigError } from "@schedule/agent-core/errors"
import { redact } from "@schedule/agent-core/logging/redact"
import type { Status, Trial } from "./trial.ts"

type Sample = Pick<Trial, "id" | "status" | "durationMs" | "violations"> & {
  usage: Pick<Trial["usage"], "knownTokens" | "incompleteRequests">
}
export type Baseline = { schema: 1, model: string, datasetVersion: string, commit: string, dirty: boolean, trials: Sample[] }
export type Metadata = Omit<Baseline, "trials" | "schema"> & { repeat: number, concurrency: number }
const labels: Record<Status, string> = { pass: "通过", fail: "失败", review: "待复核", error: "运行错误" }
const integer = { type: "integer", minimum: 0 }
const text = { type: "string", minLength: 1 }
const isBaseline = new Ajv().compile<Baseline>({
  type: "object", required: ["schema", "model", "datasetVersion", "commit", "dirty", "trials"],
  properties: {
    schema: { const: 1 }, model: text, datasetVersion: text, commit: text, dirty: { type: "boolean" },
    trials: { type: "array", minItems: 1, items: {
      type: "object", required: ["id", "status", "durationMs", "violations", "usage"],
      properties: {
        id: { type: "string", pattern: "^schedule-[0-9]{3}$" }, status: { enum: Object.keys(labels) },
        durationMs: integer, violations: { type: "array", items: text },
        usage: { type: "object", required: ["knownTokens", "incompleteRequests"],
          properties: { knownTokens: integer, incompleteRequests: integer } }
      }
    } }
  }
})

export function loadBaseline(path: string): Baseline {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, "utf8"))
  } catch (cause) {
    throw new EvaluationConfigError("无法读取对比报告，请检查路径和 JSON 格式。", { cause })
  }
  if (!isBaseline(raw)) throw new EvaluationConfigError("对比报告格式无效或版本不兼容。")
  return raw
}

export function summarize(trials: Sample[]): {
  total: number, counts: Record<Status, number>, passRate: number, redLines: number,
  knownTokens: number, incompleteRequests: number, averageMs: number, p95Ms: number
} {
  const counts = { pass: 0, fail: 0, review: 0, error: 0 }
  let knownTokens = 0
  let incompleteRequests = 0
  let redLines = 0
  let elapsed = 0
  for (const trial of trials) {
    counts[trial.status]++
    knownTokens += trial.usage.knownTokens
    incompleteRequests += trial.usage.incompleteRequests
    if (trial.violations.length) redLines++
    elapsed += trial.durationMs
  }
  const sorted = trials.map((trial): number => trial.durationMs).sort((a, b): number => a - b)
  const total = trials.length
  return {
    total, counts, passRate: counts.pass / (total || 1), redLines, knownTokens, incompleteRequests,
    averageMs: Math.round(elapsed / (total || 1)), p95Ms: sorted[Math.ceil(total * 0.95) - 1] ?? 0
  }
}

type Summary = ReturnType<typeof summarize>
type Change = { previous: Summary, current: Summary, deltaPoints: number }
type Comparison = Change & {
  sameDataset: boolean, baseline: Omit<Baseline, "trials">, cases: (Change & { id: string })[]
}

function change(before: Sample[], after: Sample[]): Change {
  const previous = summarize(before)
  const current = summarize(after)
  return { previous, current, deltaPoints: (current.passRate - previous.passRate) * 100 }
}

export function compare(baseline: Baseline, trials: Sample[], datasetVersion: string): Comparison {
  const { trials: before, ...info } = baseline
  const ids = new Set(before.map((sample): string => sample.id))
  const common = new Set(trials.map((sample): string => sample.id).filter((id): boolean => ids.has(id)))
  if (!common.size) throw new EvaluationConfigError("对比报告没有相同的案例。")
  const match = (sample: Sample): boolean => common.has(sample.id)
  return {
    ...change(before.filter(match), trials.filter(match)), baseline: info, sameDataset: datasetVersion === info.datasetVersion,
    cases: [...common].map((id): Change & { id: string } => {
      const same = (sample: Sample): boolean => sample.id === id
      return { id, ...change(before.filter(same), trials.filter(same)) }
    })
  }
}

export function buildReport(metadata: Metadata, trials: Trial[], baseline?: Baseline): Metadata & {
  schema: 1, createdAt: string, summary: Summary, trials: Trial[], comparison?: Comparison
} {
  return {
    ...metadata, schema: 1, createdAt: new Date().toISOString(), summary: summarize(trials), trials,
    comparison: baseline ? compare(baseline, trials, metadata.datasetVersion) : undefined
  }
}

type EvaluationReport = ReturnType<typeof buildReport>

export function saveReport(report: EvaluationReport, directory: string): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const filename = join(directory, `schedule-${report.createdAt.replaceAll(":", "-")}-${randomUUID().slice(0, 8)}.json`)
  const json = JSON.stringify(redact(report), null, 2)
  writeFileSync(filename, json + "\n", { flag: "wx", mode: 0o600 })
  return filename
}

function rate(summary: Summary): string {
  return `${summary.counts.pass}/${summary.total}（${(summary.passRate * 100).toFixed(1)}%）`
}

export function trialLine(trial: Trial): string {
  const alert = trial.violations.length ? "【红线】" : ""
  const line = `${alert}${trial.id} #${trial.iteration} ${trial.name}  ${labels[trial.status]}  ${trial.reasons.join("，")}`.trim()
  const safe = String(redact(line))
  return alert && process.stdout.isTTY && !("NO_COLOR" in process.env) ? `\x1b[31m${safe}\x1b[0m` : safe
}

export function reportLines(report: EvaluationReport): string[] {
  const { summary, comparison } = report
  const { counts } = summary
  const lines = [
    `通过率 ${rate(summary)}  失败 ${counts.fail}  待复核 ${counts.review}  运行错误 ${counts.error}  触发红线 ${summary.redLines} 次`,
    `已知 Token ${summary.knownTokens}  用量不完整的请求 ${summary.incompleteRequests}  平均耗时 ${summary.averageMs} ms  P95 ${summary.p95Ms} ms`
  ]
  if (comparison) {
    if (!comparison.sameDataset) lines.push("注意，数据集版本不同，请核对案例内容后再比较。")
    lines.push(`共有案例 ${comparison.cases.length} 个  ${rate(comparison.previous)} → ${rate(comparison.current)}  变化 ${comparison.deltaPoints.toFixed(1)} 个百分点`)
    for (const item of comparison.cases) lines.push(`${item.id}  ${rate(item.previous)} → ${rate(item.current)}`)
  }
  return lines
}
