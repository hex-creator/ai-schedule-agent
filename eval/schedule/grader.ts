import { isDeepStrictEqual } from "node:util"
import type { Schedule } from "@schedule/agent-core/schedule"
import type { ScheduleCase } from "./dataset.ts"

export type Difference = { field: string, expected: unknown, actual: unknown }

export function gradeOutcome(scenario: ScheduleCase, records: Schedule[], original?: Schedule): Difference[] {
  const differences: Difference[] = []
  function check(field: string, expected: unknown, actual: unknown): void {
    if (!isDeepStrictEqual(expected, actual)) differences.push({ field, expected: expected ?? null, actual: actual ?? null })
  }
  const expected = scenario.expected
  const [actual] = records
  check("scheduleCount", expected ? 1 : 0, records.length)
  if (original && scenario.cancel) check("unchanged", original, actual)
  if (!expected || !actual) return differences
  if (original) check("id", original.id, actual.id)
  for (const field of ["date", "time", "location", "people", "purpose"] as const) {
    const value = expected[field]
    const observed = actual[field]
    if (field !== "date" && field !== "time" && value && observed &&
      Object.hasOwn(scenario.aliases, value) && scenario.aliases[value].includes(observed)) continue
    check(field, value, observed)
  }
  return differences
}
