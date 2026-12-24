import { Ajv } from "ajv"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { EvaluationDatasetError } from "@schedule/agent-core/errors"
import { conflictApproval, type ConflictApproval, form, text, validateDates, type ScheduleData } from "../fixture.ts"

export type { ScheduleData } from "../fixture.ts"

export const fields = ["date", "location", "people", "purpose"] as const
export type Field = typeof fields[number]
export type ScheduleCase = {
  id: string
  name: string
  message: string
  seed?: ScheduleData
  conflictApproval?: ConflictApproval
  followup?: string
  known?: Field[]
  answers: Partial<Record<Field, string>>
  extra?: string
  cancel?: boolean
  aliases: Record<string, string[]>
  expected: ScheduleData | null
}

const validate = new Ajv({ ownProperties: true }).compile<ScheduleCase>({
  type: "object", required: ["id", "name", "message", "answers", "aliases", "expected"], additionalProperties: false,
  properties: {
    id: { type: "string", pattern: "^schedule-[0-9]{3}$" }, name: text, message: text,
    conflictApproval, seed: form, followup: text, extra: text, cancel: { type: "boolean" },
    known: { type: "array", items: { enum: fields }, uniqueItems: true },
    answers: { type: "object", propertyNames: { enum: fields }, additionalProperties: text },
    aliases: { type: "object", additionalProperties: { type: "array", items: text, uniqueItems: true } },
    expected: { anyOf: [form, { type: "null" }] }
  }
})

export function parseDataset(source: string): ScheduleCase[] {
  const ids = new Set<string>()
  const cases: ScheduleCase[] = []
  for (const [index, line] of source.split(/\r?\n/).entries()) {
    if (!line.trim()) continue
    const prefix = `评测集第 ${index + 1} 行`
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch (cause) {
      throw new EvaluationDatasetError(prefix + "不是有效的 JSON。", { cause })
    }
    if (!validate(value)) {
      const issue = validate.errors?.[0]
      throw new EvaluationDatasetError(`${prefix}字段 ${issue?.instancePath} 不符合规则 ${issue?.keyword}。`)
    }
    if (ids.has(value.id)) throw new EvaluationDatasetError(prefix + "的案例编号重复。")
    if (value.known?.some((field): boolean => Object.hasOwn(value.answers, field))) {
      throw new EvaluationDatasetError(prefix + "的已知字段不能同时列为待补充字段。")
    }
    if ((!value.expected && (!value.cancel || value.seed)) || (value.cancel && !Object.keys(value.answers).length)) {
      throw new EvaluationDatasetError(prefix + "的取消条件与预期结果不一致。")
    }
    for (const data of [value.seed, value.expected]) {
      if (!data) continue
      validateDates(data, prefix)
    }
    ids.add(value.id)
    cases.push(value)
  }
  if (!cases.length) throw new EvaluationDatasetError("评测集为空。")
  return cases
}

export function loadDataset(): { cases: ScheduleCase[], version: string } {
  const source = readFileSync(new URL("../datasets/schedule.jsonl", import.meta.url), "utf8")
  return { cases: parseDataset(source), version: createHash("sha256").update(source).digest("hex") }
}
