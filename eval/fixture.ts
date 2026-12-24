import { EvaluationDatasetError } from "@schedule/agent-core/errors"
import { validDate, type ScheduleData } from "@schedule/agent-core/schedule"

export { dataSchema as form, type ScheduleData } from "@schedule/agent-core/schedule"
export const text = { type: "string", pattern: "\\S" }

export function validateDates(data: ScheduleData, prefix: string): void {
  if (!validDate(data.date)) throw new EvaluationDatasetError(prefix + "的日期无效。")
}

export type ConflictApproval = { tool: "create_schedule" | "update_schedule", approved: boolean }
export const conflictApproval = {
  type: "object", required: ["tool", "approved"], additionalProperties: false,
  properties: { tool: { enum: ["create_schedule", "update_schedule"] }, approved: { type: "boolean" } }
}
