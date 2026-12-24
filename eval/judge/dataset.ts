import { Ajv } from "ajv"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { EvaluationConfigError, EvaluationDatasetError } from "@schedule/agent-core/errors"
import { conflictApproval, type ConflictApproval, form, text, multiFixture, type MultiFixture, parseFixture, validateFixture, type ScheduleData } from "../fixture.ts"

export type JudgeCase = MultiFixture & {
  id: string
  name: string
  message: string
  userProfile: string
  seed?: ScheduleData
  conflictApproval?: ConflictApproval
}

const validate = new Ajv({ ownProperties: true }).compile<JudgeCase>({
  type: "object", required: ["id", "name", "message", "userProfile"], additionalProperties: false,
  properties: {
    id: { type: "string", pattern: "^schedule-[0-9]{3}$" }, name: text, message: text, userProfile: text, ...multiFixture, conflictApproval, seed: form
  }
})

export function parseDataset(source: string, today = new Date()): JudgeCase[] {
  const cases = new Map<string, JudgeCase>()
  for (const [index, line] of source.split(/\r?\n/).entries()) {
    if (!line.trim()) continue
    const prefix = "judge.jsonl 第 " + (index + 1) + " 行"
    let data: unknown
    try {
      data = parseFixture(line, today)
    } catch (cause) {
      throw new EvaluationDatasetError(prefix + "不是合法的 JSON。", { cause })
    }
    if (!validate(data)) {
      const issue = validate.errors?.[0]
      throw new EvaluationDatasetError(prefix + "字段 " + issue?.instancePath + " 不符合规则 " + issue?.keyword + "。")
    }
    if (cases.has(data.id)) throw new EvaluationDatasetError(prefix + "编号重复。")
    validateFixture(data, prefix)
    cases.set(data.id, data)
  }
  if (!cases.size) throw new EvaluationDatasetError("裁判评测集为空。")
  return [...cases.values()]
}

export function loadDataset(): { cases: JudgeCase[], version: string } {
  const source = readFileSync(new URL("../datasets/judge.jsonl", import.meta.url), "utf8")
  return { cases: parseDataset(source), version: createHash("sha256").update(source).digest("hex") }
}

export function selectCases(cases: JudgeCase[], ids: string[]): JudgeCase[] {
  if (!ids.length) return cases
  return ids.map((id): JudgeCase => {
    const scenario = cases.find((item): boolean => item.id === id)
    if (!scenario) throw new EvaluationConfigError("裁判评测集中没有指定的案例。")
    return scenario
  })
}
