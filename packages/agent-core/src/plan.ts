import { Ajv } from "ajv"
import { PlanValidationError } from "./errors.ts"
import { queryTool } from "./tools/schedules.ts"

import type { Plan, Task } from "@schedule/protocol"
export type { Plan, Task } from "@schedule/protocol"

export const maxTasks = 8
const id = { type: "string", pattern: "^[a-zA-Z0-9_-]{1,32}$" }
const text = { type: "string", pattern: "\\S", maxLength: 500 }
const common = {
  id,
  description: { ...text, description: "给用户看的简短任务名称。不要预写结果。" },
  dependsOn: {
    type: "array", items: id, uniqueItems: true, maxItems: maxTasks - 1,
    description: "直接前置任务的 id。独立查询填 []。例如先查 a 再查 b，b 填 [\"a\"]。"
  }
}

type TaskSchema = {
  type: "object"
  properties: Record<string, object>
  required: string[]
  additionalProperties: false
}

function taskSchema(fields: Record<string, object>): TaskSchema {
  const properties = { ...common, ...fields }
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false }
}

export const planTool = {
  name: "create_plan",
  description: `创建最多 ${maxTasks} 个任务的日程计划。任务 id 必须唯一。依赖只能指向计划中的其他任务，不能形成环。tool 任务用 ${queryTool.name} 查询日程，llm 任务仅分析直接依赖的结果。`,
  input_schema: {
    type: "object" as const,
    properties: {
      goal: text,
      tasks: {
        type: "array",
        minItems: 1,
        maxItems: maxTasks,
        items: {
          oneOf: [
            taskSchema({
              type: { const: "tool" },
              tool: { type: "string", const: queryTool.name, description: `工具名必须为 ${queryTool.name}。` },
              input: queryTool.input_schema
            }),
            taskSchema({
              type: { const: "llm" },
              instruction: { ...text, description: "明确本步要分析的数据和预期结果。至少依赖一个任务。" }
            })
          ]
        }
      }
    },
    required: ["goal", "tasks"],
    additionalProperties: false
  }
}

const ajv = new Ajv({ verbose: true })
const validate = ajv.compile<Plan>(planTool.input_schema)

function formatPlanError(): string {
  const error = validate.errors?.find((issue): boolean => issue.keyword === "oneOf")
  const task = error?.data
  if (error && typeof task === "object" && task !== null && "type" in task && task.type === "tool") {
    const name = "tool" in task ? task.tool : undefined
    if (name !== queryTool.name) {
      const value = typeof name === "string" ? JSON.stringify(name.slice(0, 64)) : "缺失或类型错误"
      const number = Number(error.instancePath.split("/").at(-1)) + 1
      return `第 ${number} 个任务的 tool 必须为 "${queryTool.name}"，当前值为 ${value}。`
    }
  }
  return `计划格式错误。${ajv.errorsText(validate.errors)}`
}

export function parsePlan(input: unknown): Plan {
  if (!validate(input)) throw new PlanValidationError(formatPlanError())

  const tasks = new Map(input.tasks.map((task): [string, Task] => [task.id, task]))
  if (tasks.size !== input.tasks.length) throw new PlanValidationError("计划中的任务 ID 重复。")

  const visiting = new Set<string>()
  const visited = new Set<string>()
  function visit(task: Task): void {
    if (visited.has(task.id)) return
    if (visiting.has(task.id)) throw new PlanValidationError(`任务 ${task.id} 存在循环依赖。`)
    if (task.type === "llm" && !task.dependsOn.length) {
      throw new PlanValidationError(`分析任务 ${task.id} 需要依赖查询或分析结果。`)
    }
    visiting.add(task.id)
    for (const id of task.dependsOn) {
      const dependency = tasks.get(id)
      if (!dependency) throw new PlanValidationError(`任务 ${task.id} 依赖的任务 ${id} 不存在。`)
      visit(dependency)
    }
    visiting.delete(task.id)
    visited.add(task.id)
  }

  for (const task of input.tasks) visit(task)
  return input
}
