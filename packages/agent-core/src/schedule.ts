import { findConflicts, needsApproval, timeChanged } from "./schedule-conflict.ts"
import { periods } from "./schedule-time.ts"
import type { ScheduleFilter as Filter } from "@schedule/protocol"
import { dirname } from "node:path"
import { mkdirSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { Ajv } from "ajv"
import { AgentError, ScheduleConflictError, ScheduleStorageError, ScheduleValidationError } from "./errors.ts"

export type ScheduleData = { date: string, time?: string, location?: string, people?: string, purpose: string }
export type Schedule = ScheduleData & { id: number, revision: number }
export type { Filter }
export type Change = Partial<Pick<ScheduleData, "date" | "purpose">> & { time?: string | null, location?: string | null, people?: string | null }

const date = { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" }
const clock = "([01][0-9]|2[0-3]):[0-5][0-9]"
const preciseTime = { type: "string", pattern: `^${clock}$` }
const time = { type: "string", pattern: `^(${periods.map((entry): string => entry.name).join("|")}|${clock})$` }
const text = { type: "string", pattern: "\\S" }
const fields = { date, time, location: text, people: text, purpose: text }
export const dataSchema = {
  type: "object" as const, properties: fields, required: ["date", "purpose"], additionalProperties: false
}
export const filterSchema = {
  type: "object" as const, additionalProperties: false,
  properties: {
    ...fields, id: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, from: date, to: date,
    fromTime: preciseTime, toTime: preciseTime
  }
}
const clearableText = { anyOf: [text, { type: "null" }] }
export const changeSchema = {
  type: "object" as const, additionalProperties: false, minProperties: 1,
  properties: { ...fields, location: clearableText, people: clearableText, time: { anyOf: [time, { type: "null" }] } }
}

const ajv = new Ajv({ ownProperties: true })
const validData = ajv.compile<ScheduleData>(dataSchema)
const validFilter = ajv.compile<Filter>(filterSchema)
const validChange = ajv.compile<Change>(changeSchema)
const validRow = ajv.compile<Schedule>({
  ...dataSchema, properties: { ...fields, id: { type: "integer" }, revision: { type: "integer" } },
  required: [...dataSchema.required, "id", "revision"]
})

export function validDate(value: string): boolean {
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

export function validQuery(value: unknown): value is Filter {
  return validFilter(value) && [value.date, value.from, value.to].every((day): boolean => !day || validDate(day))
    && !(value.from && value.to && value.from > value.to)
    && !(value.fromTime && value.toTime && value.fromTime > value.toTime)
}

export function normalizeSchedule(value: unknown): ScheduleData {
  if (!validData(value) || !validDate(value.date)) {
    throw new ScheduleValidationError("日期和事由必填。地点和人物可省略，填写时不能留空。时刻可省略，或填写早上、中午、下午、晚上、HH:mm。")
  }
  const data = { ...value, purpose: value.purpose.trim() }
  if (data.location) data.location = data.location.trim()
  if (data.people) data.people = data.people.trim()
  return data
}

export function changedSchedule(current: Schedule, change: Change): ScheduleData {
  if (!validChange(change)) throw new ScheduleValidationError("请提供需要修改的字段。")
  const { date, time, location, people, purpose } = current
  const merged = { date, time, location, people, purpose, ...change }
  for (const field of ["time", "location", "people"] as const) {
    if (merged[field] === null || merged[field] === undefined) delete merged[field]
  }
  return normalizeSchedule(merged)
}

function storage<T>(operation: () => T): T {
  try {
    return operation()
  } catch (cause) {
    if (cause instanceof AgentError) throw cause
    throw new ScheduleStorageError("无法访问日程库。", { cause })
  }
}

const directory = new URL("../../../.local/", import.meta.url)
const defaultFile = process.env.NODE_ENV === "test" ? ":memory:" : fileURLToPath(new URL("schedules.sqlite", directory))

export class ScheduleStore {
  private connection?: DatabaseSync
  private readonly file: string

  constructor(file = defaultFile) {
    this.file = file
  }

  private get db(): DatabaseSync {
    if (!this.connection) {
      if (this.file !== ":memory:") mkdirSync(dirname(this.file), { recursive: true })
      const db = new DatabaseSync(this.file)
      try {
        db.exec(`PRAGMA busy_timeout=5000;
          CREATE TABLE IF NOT EXISTS schedules (
            id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, time TEXT,
            location TEXT NOT NULL, people TEXT NOT NULL, purpose TEXT NOT NULL,
            revision INTEGER NOT NULL DEFAULT 1
          ) STRICT`)
        this.connection = db
      } catch (cause) {
        db.close()
        throw cause
      }
    }
    return this.connection
  }

  close(): void {
    this.connection?.close()
    this.connection = undefined
  }

  find(filter: Filter = {}): Schedule[] {
    if (!validQuery(filter)) throw new ScheduleValidationError("请核对日程查询条件和日期范围。")
    return storage<Schedule[]>((): Schedule[] => {
      const clauses: string[] = []
      const values: (string | number)[] = []
      for (const key of ["id", "date", "time", "from", "to", "location", "people", "purpose"] as const) {
        const value = filter[key]
        if (value === undefined) continue
        if (key === "from" || key === "to") clauses.push(key === "from" ? "date >= ?" : "date <= ?")
        else if (key === "time") {
          const period = periods.find((item): boolean => item.name === value)
          if (period) {
            clauses.push("(time = ? OR (time >= ? AND time < ?))")
            values.push(period.name, period.start, period.end)
            continue
          }
          clauses.push("time = ?")
        } else if (key === "id" || key === "date") clauses.push(key + " = ?")
        else clauses.push(`instr(${key}, ?) > 0`)
        values.push(typeof value === "string" ? value.trim() : value)
      }
      if (filter.fromTime || filter.toTime) {
        clauses.push("time BETWEEN ? AND ?")
        values.push(filter.fromTime ?? "00:00", filter.toTime ?? "23:59")
      }
      const where = clauses.length ? " WHERE " + clauses.join(" AND ") : ""
      return this.db.prepare(`SELECT * FROM schedules${where} ORDER BY date,
        CASE time WHEN '早上' THEN '06:00' WHEN '中午' THEN '12:00' WHEN '下午' THEN '14:00' WHEN '晚上' THEN '18:00' ELSE time END, id`)
        .all(...values).map((row): Schedule => {
          if (row.time === null) delete row.time
          if (row.location === "") delete row.location
          if (row.people === "") delete row.people
          if (!validRow(row)) throw new ScheduleStorageError("日程记录无效。")
          return { ...row }
        })
    })
  }

  create(input: unknown): Schedule {
    const data = normalizeSchedule(input)
    const { date, time, location, people, purpose } = data
    const result = storage<number>((): number => Number(this.db.prepare(
      "INSERT INTO schedules(date,time,location,people,purpose) VALUES(?,?,?,?,?)"
    ).run(date, time ?? null, location ?? "", people ?? "", purpose).lastInsertRowid))
    return { ...data, id: result, revision: 1 }
  }

  update(current: Schedule, change: Change): Schedule {
    return this.replace(current, changedSchedule(current, change))
  }

  private replace(current: Schedule, data: ScheduleData): Schedule {
    const { id, revision } = current
    const { date, time, location, people, purpose } = data
    const result = storage<number | bigint>((): number | bigint => this.db.prepare(
      "UPDATE schedules SET date=?,time=?,location=?,people=?,purpose=?,revision=revision+1 WHERE id=? AND revision=?"
    ).run(date, time ?? null, location ?? "", people ?? "", purpose, id, revision).changes)
    if (!result) throw new ScheduleConflictError("日程已变化，请重新查询后修改。")
    return { ...data, id, revision: revision + 1 }
  }

  saveChecked(data: ScheduleData, current?: Schedule, approved: readonly Schedule[] = []): Schedule | Schedule[] {
    return storage<Schedule | Schedule[]>((): Schedule | Schedule[] => {
      const db = this.db
      db.exec("BEGIN IMMEDIATE")
      try {
        if (current && this.find({ id: current.id })[0]?.revision !== current.revision) {
          throw new ScheduleConflictError("日程已变化，请重新查询后修改。")
        }
        const conflicts = timeChanged(data, current)
          ? findConflicts(data, this.find({ date: data.date }), current)
          : []
        const result = needsApproval(conflicts, approved)
          ? conflicts
          : current ? this.replace(current, data) : this.create(data)
        db.exec("COMMIT")
        return result
      } catch (cause) {
        if (db.isTransaction) db.exec("ROLLBACK")
        throw cause
      }
    })
  }

  delete(current: Schedule): void {
    const result = storage<number | bigint>((): number | bigint => this.db.prepare(
      "DELETE FROM schedules WHERE id=? AND revision=?"
    ).run(current.id, current.revision).changes)
    if (!result) throw new ScheduleConflictError("日程已变化，请重新查询后删除。")
  }
}
