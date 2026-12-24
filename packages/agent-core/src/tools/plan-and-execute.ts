import type { ScheduleStore } from "../schedule.ts"
import { Ajv } from "ajv"
import type Anthropic from "@anthropic-ai/sdk"
import type { MainContext } from "../compaction.ts"
import { ToolCallError } from "../errors.ts"
import type { StreamOutput } from "../model.ts"
import { runPlan } from "../plan-runner.ts"
import { executeTool } from "./executor.ts"

export const planAndExecuteTool = {
  name: "plan_and_execute",
  description: "为需要分析的日程问题生成并执行只读计划，直接给出最终回答。用户要求制定计划、分项查询、依次输出、分析日程时单独调用。简单查询和写入日程不使用。",
  strict: true,
  input_schema: {
    type: "object",
    properties: { goal: { type: "string", description: "根据当前问题和用户补充信息概括目标，保留日期范围、条件及输出顺序。" } },
    required: ["goal"],
    additionalProperties: false
  }
} satisfies Anthropic.Tool

export const validatePlanGoal = new Ajv({ ownProperties: true }).compile<{ goal: string }>({
  ...planAndExecuteTool.input_schema,
  properties: { goal: { type: "string", pattern: "\\S" } }
})

export function executePlanTool(
  main: MainContext, input: unknown, signal: AbortSignal, output: StreamOutput | undefined,
  supplements: readonly { question: string, answer: string }[], schedules: ScheduleStore
): Promise<string> {
  return executeTool({
    definition: planAndExecuteTool,
    permission: "allow",
    execute(params, active): Promise<string> {
      if (!validatePlanGoal(params)) throw new ToolCallError("计划工具需要一个非空目标。")
      output?.toolStart?.(planAndExecuteTool.name)
      const content = JSON.stringify({ user_message: main.question.content, goal: params.goal, supplements })
      return runPlan(main, [{ role: "user", content }], active, schedules, output)
    }
  }, input, signal)
}
