import { Ajv } from "ajv"
import type { Message } from "./context-manager.ts"
import { SummaryValidationError } from "./errors.ts"

const sections = ["goals", "facts", "corrections", "completed", "pending"] as const
type Entry = { turn: number, text: string }
export type Summary = Record<typeof sections[number], Entry[]>
export type Checkpoint = { through: number, summary: Summary }

const entries = {
  type: "array",
  items: {
    type: "object",
    properties: { turn: { type: "integer", minimum: 1 }, text: { type: "string", pattern: "\\S" } },
    required: ["turn", "text"],
    additionalProperties: false
  }
}
export const summarySchema = {
  type: "object",
  properties: Object.fromEntries(sections.map((key): [string, typeof entries] => [key, entries])),
  required: sections,
  additionalProperties: false
}

const validate = new Ajv().compile<Summary>(summarySchema)

export function parseSummary(text: string, through: number, previous?: Checkpoint): Summary {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch (cause) {
    throw new SummaryValidationError("摘要必须是合法的 JSON 对象。", { cause })
  }
  if (!validate(data)) throw new SummaryValidationError("摘要字段或条目格式不符合要求。")
  const sources = new Set<number>()
  if (previous) {
    for (const entry of Object.values(previous.summary).flat()) sources.add(entry.turn)
  }
  const items = Object.values(data).flat()
  if (!items.length) throw new SummaryValidationError("摘要不能丢弃全部历史信息。")
  for (const item of items) {
    if (item.turn > through || (previous && item.turn <= previous.through && !sources.has(item.turn))) {
      throw new SummaryValidationError("摘要引用了输入中不存在的轮次。")
    }
  }
  return data
}

export function summaryMessages(checkpoint?: Checkpoint): Message[] {
  if (!checkpoint) return []
  return [
    { role: "user", content: `以下是截至第 ${checkpoint.through} 轮的历史参考资料。` },
    { role: "assistant", content: JSON.stringify(checkpoint.summary) }
  ]
}
