import type { PendingApprovals } from "./pending-approval.ts"
import { Ajv } from "ajv"
import type Anthropic from "@anthropic-ai/sdk"
import { ScheduleNotFoundError, ScheduleValidationError, ToolCallError } from "../errors.ts"
import {
  changedSchedule, changeSchema, dataSchema, filterSchema, normalizeSchedule, validQuery,
  type Change, type Filter, type Schedule, type ScheduleData, type ScheduleStore
} from "../schedule.ts"
import { executeTool, type Approval, type ConfirmTool } from "./executor.ts"

export const queryTool = {
  name: "query_schedules" as const,
  description: "查询日程。date 指定日期，from 和 to 指定日期范围，fromTime 和 toTime 按 HH:mm 筛选每天的具体时刻，均包含边界。time 指定时段时也匹配段内具体时刻，指定时刻时精确匹配，地点、人物、事由按子串匹配。条件取交集，空对象查询全部。",
  input_schema: filterSchema
}
const target = { ...filterSchema, minProperties: 1 }
const createTool = {
  name: "create_schedule",
  description: "添加一条日程。日期和事由必填。日期用 YYYY-MM-DD，时刻、地点和人物可省略。人物可用顿号分隔。",
  input_schema: dataSchema
}
const updateTool = {
  name: "update_schedule",
  description: "用 filter 匹配原日程。change 只传变更字段，time、location 或 people 设为 null 可清除对应字段。",
  input_schema: {
    type: "object" as const, additionalProperties: false, required: ["filter", "change"],
    properties: { filter: target, change: changeSchema }
  }
}
const deleteTool = {
  name: "delete_schedule",
  description: "按条件匹配一条日程，请求用户确认后删除。",
  input_schema: target
}
export const writeTools: Anthropic.Tool[] = [createTool, updateTool, deleteTool]
const validateUpdate = new Ajv({ ownProperties: true }).compile<{ filter: Filter, change: Change }>(updateTool.input_schema)

function format(item: ScheduleData & { id?: number }): string {
  return [item.id && `#${item.id}`, item.date, item.time, item.location, item.people, item.purpose].filter(Boolean).join(" · ")
}

export function querySchedules(store: ScheduleStore, input: unknown, signal: AbortSignal): string {
  signal.throwIfAborted()
  if (!validQuery(input)) throw new ScheduleValidationError("请核对日期和筛选条件，查询全部时传入 {}。")
  return store.find(input).map(format).join("\n") || "未找到匹配的日程。"
}

function saveSchedule(
  store: ScheduleStore, data: ScheduleData, current: Schedule | undefined,
  signal: AbortSignal, confirm?: ConfirmTool, pending?: PendingApprovals
): Promise<string> {
  const action = current ? "修改" : "添加"
  function attempt(approved: readonly Schedule[]): string | Approval {
    const result = store.saveChecked(data, current, approved)
    if (!Array.isArray(result)) return "已" + action + "日程 " + format(result)
    const proposed = current ? "修改后日程 " + format({ ...data, id: current.id }) : "新增日程 " + format(data)
    return {
      preview: ["发现时间冲突", "已有日程", ...result.map(format), proposed, `是否仍然${action}？`].join("\n"),
      label: "仍然" + action,
      cancelMessage: "已取消" + action + "。",
      defer: pending && ((operation): string => pending.defer(action, operation)),
      execute: (): string | Approval => attempt(result)
    }
  }
  return executeTool({
    definition: current ? updateTool : createTool,
    permission: "ask",
    prepare: (): string | Approval => attempt([])
  }, data, signal, confirm)
}

export async function writeSchedule(
  store: ScheduleStore, name: string, input: unknown, signal: AbortSignal, confirm?: ConfirmTool, pending?: PendingApprovals
): Promise<string> {
  signal.throwIfAborted()
  if (name === createTool.name) return saveSchedule(store, normalizeSchedule(input), undefined, signal, confirm, pending)
  let filter: Filter
  let change: Change | undefined
  if (name === updateTool.name) {
    if (!validateUpdate(input)) throw new ScheduleValidationError("请指定原日程和要修改的字段。")
    filter = input.filter
    change = input.change
  } else if (name === deleteTool.name) {
    if (!validQuery(input) || !Object.keys(input).length) throw new ScheduleValidationError("请指定要删除的日程。")
    filter = input
  } else throw new ToolCallError("未知的日程工具。")
  const matches = store.find(filter)
  if (!matches.length) throw new ScheduleNotFoundError("未找到匹配的日程，未执行操作。")
  if (matches.length > 1) {
    throw new ScheduleValidationError("匹配到多条日程。请用户选择一个编号。\n" + matches.map(format).join("\n"))
  }
  const [item] = matches
  if (change) return saveSchedule(store, changedSchedule(item, change), item, signal, confirm, pending)
  return executeTool({
    definition: deleteTool,
    permission: "ask",
    prepare(): Approval {
      const preview = "确认删除以下日程？\n" + format(item)
      return {
        defer: pending && ((operation): string => pending.defer("删除", operation)),
        preview, label: "确认删除", cancelMessage: "已取消删除。",
        execute(): string {
          store.delete(item)
          return "已删除日程 " + format(item)
        }
      }
    }
  }, input, signal, confirm)
}

function writeKey(name: string, input: unknown): string {
  return JSON.stringify([name, input], (key: string, value: unknown): unknown => {
    if (typeof value === "string" && ["location", "people", "purpose"].includes(key)) return value.trim()
    if (!value || typeof value !== "object" || Array.isArray(value)) return value
    const fields: Record<string, unknown> = { ...value }
    return Object.fromEntries(Object.keys(fields).sort().map((field): [string, unknown] => [field, fields[field]]))
  })
}

export class TurnWrites {
  private readonly completed = new Map<string, string>()
  private readonly ids = new Map<string, string>()

  async execute(
    store: ScheduleStore, call: Anthropic.ToolUseBlock, signal: AbortSignal, confirm?: ConfirmTool, pending?: PendingApprovals
  ): Promise<string> {
    signal.throwIfAborted()
    const key = writeKey(call.name, call.input)
    const prior = this.ids.get(call.id)
    if (prior !== undefined && prior !== key) throw new ToolCallError("写入调用编号已用于其他操作。")
    const cached = this.completed.get(key)
    if (cached !== undefined) {
      this.ids.set(call.id, key)
      return "重复请求，未再次执行。上次结果为 " + cached
    }
    const result = await writeSchedule(store, call.name, call.input, signal, confirm, pending)
    this.ids.set(call.id, key)
    this.completed.set(key, result)
    return result
  }
}
