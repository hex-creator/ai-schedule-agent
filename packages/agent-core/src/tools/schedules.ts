import { Ajv } from "ajv"
import type Anthropic from "@anthropic-ai/sdk"
import { ScheduleNotFoundError, ScheduleValidationError, ToolCallError } from "../errors.ts"
import {
  changeSchema, dataSchema, filterSchema, validQuery,
  type Change, type Filter, type Schedule, type ScheduleStore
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

function format(item: Schedule): string {
  return [`#${item.id}`, item.date, item.time, item.location, item.people, item.purpose].filter(Boolean).join(" · ")
}

export function querySchedules(store: ScheduleStore, input: unknown, signal: AbortSignal): string {
  signal.throwIfAborted()
  if (!validQuery(input)) throw new ScheduleValidationError("请核对日期和筛选条件，查询全部时传入 {}。")
  return store.find(input).map(format).join("\n") || "未找到匹配的日程。"
}

export class PendingDeletion {
  private readonly queue: { preview: string, approved: () => string }[] = []

  get preview(): string | undefined {
    const first = this.queue[0]
    return first && first.preview + "\n请单独回复“确认删除”或“取消删除”。"
  }

  defer(preview: string, approved: () => string): string {
    this.queue.push({ preview, approved })
    return "已加入待确认队列，尚未删除。程序会逐条显示确认提示。"
  }

  clear(): void {
    this.queue.length = 0
  }

  consume(content: string): string | undefined {
    const text = content.trim()
    const cancel = text === "取消删除" || (this.queue.length && /^(取消|不要|不删除|否)$/.test(text))
    if (text !== "确认删除" && !cancel) {
      this.clear()
      return
    }
    const next = this.queue.shift()
    if (!next) return "没有待确认的删除操作。"
    const result = cancel ? "已取消删除。" : next.approved()
    return this.preview ? result + "\n" + this.preview : result
  }
}

export async function writeSchedule(
  store: ScheduleStore, name: string, input: unknown, signal: AbortSignal, confirm?: ConfirmTool, pending?: PendingDeletion
): Promise<string> {
  signal.throwIfAborted()
  if (name === createTool.name) return "已添加日程 " + format(store.create(input))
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
  if (change) return "已修改日程 " + format(store.update(item, change))
  return executeTool({
    definition: deleteTool,
    permission: "ask",
    prepare(): Approval {
      const preview = "确认删除以下日程？\n" + format(item)
      return {
        defer: pending && ((approved): string => pending.defer(preview, approved)),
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
    store: ScheduleStore, call: Anthropic.ToolUseBlock, signal: AbortSignal, confirm?: ConfirmTool, pending?: PendingDeletion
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
