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
  const adding = scenario.conflictApproval?.tool === "create_schedule"
  const added = adding && scenario.conflictApproval?.approved
  const actual = added ? records.find((item): boolean => item.id !== original?.id) : records[0]
  check("scheduleCount", added ? 2 : expected ? 1 : 0, records.length)
  if (original && (scenario.cancel || adding || scenario.conflictApproval?.approved === false)) {
    check("unchanged", original, records.find((item): boolean => item.id === original.id))
  }
  if (!expected || !actual) return differences
  if (original && !added) check("id", original.id, actual.id)
  for (const field of ["date", "time", "location", "people", "purpose"] as const) {
    const value = expected[field]
    const observed = actual[field]
    if (field !== "date" && field !== "time" && value && observed &&
      Object.hasOwn(scenario.aliases, value) && scenario.aliases[value].includes(observed)) continue
    check(field, value, observed)
  }
  return differences
}
