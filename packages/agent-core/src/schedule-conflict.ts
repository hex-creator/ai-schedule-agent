import type { Schedule, ScheduleData } from "./schedule.ts"
import { overlaps } from "./schedule-time.ts"

export function timeChanged(data: ScheduleData, current?: Schedule): boolean {
  return Boolean(data.time && (!current || current.date !== data.date || current.time !== data.time))
}

export function findConflicts(data: ScheduleData, records: Schedule[], current?: Schedule): Schedule[] {
  return records.filter((item): boolean =>
    item.id !== current?.id && item.date === data.date && overlaps(item.time, data.time))
}

export function needsApproval(conflicts: Schedule[], approved: readonly Schedule[]): boolean {
  const revisions = new Map(approved.map((item): [number, number] => [item.id, item.revision]))
  return conflicts.some((item): boolean => revisions.get(item.id) !== item.revision)
}
