import { EvaluationDatasetError } from "@schedule/agent-core/errors"
import { validDate, type ScheduleData } from "@schedule/agent-core/schedule"

export { dataSchema as form, type ScheduleData } from "@schedule/agent-core/schedule"
export const text = { type: "string", pattern: "\\S" }

export function validateDates(data: ScheduleData, prefix: string): void {
  if (!validDate(data.date)) throw new EvaluationDatasetError(prefix + "的日期无效。")
}
