import { Ajv } from "ajv"
import type Anthropic from "@anthropic-ai/sdk"
import { ScheduleValidationError, ToolCallError } from "../errors.ts"
import {
  changeSchema, dataSchema, filterSchema, validQuery,
  type Change, type Filter, type Schedule, type ScheduleStore
} from "../schedule.ts"
import { executeTool, type Approval, type ConfirmTool } from "./executor.ts"

export const queryTool = {
  name: "query_schedules" as const,
  description: "查询日程。date 指定日期，from 和 to 指定日期范围，fromTime 和 toTime 按 HH:mm 筛选每天的具体时刻，均包含边界。time 精确匹配时段或时刻，地点、人物、事由按子串匹配。条件取交集，空对象查询全部。",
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
  if (!validQuery(input)) throw new ScheduleValidationError("日程查询条件无效。")
  return store.find(input).map(format).join("\n") || "未找到匹配的日程。"
}

export class PendingDeletion {
  private approved?: () => string

  defer(preview: string, approved: () => string): string {
    this.approved = approved
    return preview + "\n请单独回复“确认删除”或“取消删除”。"
  }

  clear(): void {
    this.approved = undefined
  }

  consume(content: string): string | undefined {
    const approved = this.approved
    this.clear()
    const text = content.trim()
    if (text === "确认删除") return approved ? approved() : "没有待确认的删除操作。"
    if (text === "取消删除" || (approved && /^(取消|不要|不删除|否)$/.test(text))) return "已取消删除。"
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
  if (!matches.length) return "未找到匹配的日程，未执行操作。"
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
