import { loadDataset as loadRules } from "../schedule/dataset.ts"
import { loadDataset as loadJudgeCases } from "./dataset.ts"
import { dataSchema } from "@schedule/agent-core/schedule"
import { normalizeTrace } from "../trace.ts"
import { readFileSync } from "node:fs"
import { Ajv } from "ajv"
import { EvaluationConfigError } from "@schedule/agent-core/errors"
import type { Status } from "../session.ts"
import type { JudgeCase } from "./dataset.ts"
import type { Trial } from "./trial.ts"
import type { Job } from "./run.ts"

type Recorded = Omit<Trial, "status"> & { status: Trial["status"] | "pass" }
export type History = { datasetVersion: string, model: string, commit: string, trials: Recorded[], legacy: boolean }
export type Prior = { schema: "judge/1" | "judge/2" | "judge/3", datasetVersion: string, rubricVersion: string, createdAt: string,
  results: { trial: { id: string }, verdict: { status: Status } }[] }

const ajv = new Ajv({ ownProperties: true })
const string = { type: "string" }
const strings = { type: "array", items: string }
const natural = { type: "integer", minimum: 0 }
const status = { enum: ["pass", "fail", "review", "error"] }
const id = { type: "string", pattern: "^schedule-[0-9]{3}$" }
const report = {
  ...dataSchema, required: [...dataSchema.required, "id", "revision"],
  properties: { ...dataSchema.properties, id: natural, revision: natural }
}
const sample = {
  type: "object", required: ["id", "iteration", "status", "trace", "actual", "violations", "reasons", "questions", "durationMs", "usage"],
  properties: {
    id, iteration: { type: "integer", minimum: 1 }, status: { enum: [...status.enum, "complete"] }, violations: strings, reasons: strings,
    actual: { type: "array", items: report },
    initial: report, errorCode: string, questions: natural, durationMs: natural, usage: { type: "object" },
    trace: { type: "array", minItems: 1, items: {
      type: "object", required: ["event"], properties: { event: string, name: string }
    } }
  }
}
const legacy = ajv.compile<Omit<History, "legacy">>({
  type: "object", required: ["schema", "model", "commit", "datasetVersion", "trials"], properties: {
    schema: { const: 1 }, model: string, commit: string, datasetVersion: string, trials: { type: "array", items: sample }
  }
})
const current = ajv.compile<Prior>({
  type: "object", required: ["schema", "datasetVersion", "rubricVersion", "createdAt", "results"],
  properties: {
    schema: { enum: ["judge/1", "judge/2", "judge/3"] }, datasetVersion: string, rubricVersion: string, createdAt: string,
    results: { type: "array", items: {
      type: "object", required: ["trial", "verdict"], properties: {
        trial: { type: "object", required: ["id"], properties: { id } },
        verdict: { type: "object", required: ["status"], properties: { status } }
      }
    } }
  }
})
const replayable = ajv.compile<{ model: string, commit: string, datasetVersion: string, results: { trial: Recorded }[] }>({
  type: "object", required: ["model", "commit", "results"], properties: {
    model: string, commit: string,
    results: { type: "array", items: { type: "object", required: ["trial"], properties: { trial: sample } } }
  }
})

function read(path: string): unknown {
  try {
    const data: unknown = JSON.parse(readFileSync(path, "utf8"))
    return data
  } catch (cause) {
    throw new EvaluationConfigError("无法读取 JSON 报告。", { cause })
  }
}

export function prior(path: string): Prior {
  const data = read(path)
  if (!current(data)) throw new EvaluationConfigError("--compare 需要模型裁判生成的 JSON 报告。")
  return data
}

export function history(path: string, version: string): History {
  const data = read(path)
  let source: History
  if (legacy(data)) source = { ...data, legacy: true }
  else if (replayable(data) && current(data)) {
    source = { model: data.model, commit: data.commit, datasetVersion: data.datasetVersion,
      trials: data.results.map((row): Recorded => row.trial), legacy: data.schema === "judge/1" }
  } else throw new EvaluationConfigError("历史轨迹不完整或报告版本不支持。")
  const compatible = source.legacy && source.datasetVersion === loadRules().version && version === loadJudgeCases().version
  if (!compatible && source.datasetVersion !== version) throw new EvaluationConfigError("回放需要与历史报告一致的数据集版本。")
  return source
}

export function replayJobs(source: History, cases: JudgeCase[], selectors: string[]): Job[] {
  const jobs: Job[] = []
  const matched = new Set<string>()
  const seen = new Set<string>()
  for (const trial of source.trials) {
    const key = trial.id + "#" + trial.iteration
    if (selectors.length && !selectors.includes(key) && !selectors.includes(trial.id)) continue
    const scenario = cases.find((entry): boolean => entry.id === trial.id)
    if (!scenario || seen.has(key)) throw new EvaluationConfigError("历史案例编号未知或重复。")
    seen.add(key)
    matched.add(key)
    matched.add(trial.id)
    if (trial.trace.find((entry): boolean => entry.event === "user")?.input !== scenario.message) {
      throw new EvaluationConfigError("历史首句与当前案例不一致。")
    }
    const { id, iteration, trace, initial, actual, violations, questions, durationMs, usage, errorCode } = trial
    const status = trial.status === "pass" || (source.legacy && trial.status === "fail") ? "complete" : trial.status
    const reasons = status === "complete" ? [] : trial.reasons
    jobs.push({ scenario, iteration, history: {
      id, name: scenario.name, iteration, status, reasons, trace: normalizeTrace(trace), initial, actual, violations, questions, durationMs, usage, errorCode
    } })
  }
  if (!jobs.length || selectors.some((key): boolean => !matched.has(key))) throw new EvaluationConfigError("未找到指定的历史轨迹。")
  return jobs
}
