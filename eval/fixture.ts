import { localDay } from "@schedule/agent-core/local-day"
import { EvaluationDatasetError } from "@schedule/agent-core/errors"
import { dataSchema as form, validDate, type ScheduleData } from "@schedule/agent-core/schedule"

export { form, type ScheduleData }
export const text = { type: "string", pattern: "\\S" }

export function validateDates(data: ScheduleData, prefix: string): void {
  if (!validDate(data.date)) throw new EvaluationDatasetError(prefix + "的日期无效。")
}

export type ConflictApproval = { tool: "create_schedule" | "update_schedule", approved: boolean }
export const conflictApproval = {
  type: "object", required: ["tool", "approved"], additionalProperties: false,
  properties: { tool: { enum: ["create_schedule", "update_schedule"] }, approved: { type: "boolean" } }
}

export type MultiFixture = { records?: ScheduleData[], deleteIds?: number[] }

export const multiFixture = {
  records: { type: "array", minItems: 1, items: form },
  deleteIds: { type: "array", minItems: 1, uniqueItems: true, items: { type: "integer", minimum: 1 } }
}

export function validateFixture(data: MultiFixture & { seed?: ScheduleData, conflictApproval?: ConflictApproval }, prefix: string): void {
  if (data.seed) validateDates(data.seed, prefix)
  for (const row of data.records ?? []) validateDates(row, prefix)
  if (data.records && (data.seed || data.conflictApproval)) throw new EvaluationDatasetError(prefix + "的多条预置日程配置冲突。")
  if (data.deleteIds?.some((id): boolean => id > (data.records?.length ?? 0))) {
    throw new EvaluationDatasetError(prefix + "的删除目标不存在。")
  }
}

export function parseFixture(line: string, today: Date): unknown {
  const weekday = (today.getDay() + 6) % 7
  const offsets = new Map<string, number>([
    ["今天", 0], ["明天", 1], ["后天", 2], ["本周一", -weekday], ["本周日", 6 - weekday], ["下周五", 11 - weekday]
  ])
  return JSON.parse(line, (key: string, value: unknown): unknown => {
    if (key !== "date" || typeof value !== "string") return value
    const offset = offsets.get(value)
    if (offset === undefined) return value
    return localDay(new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset, 12))
  })
}
