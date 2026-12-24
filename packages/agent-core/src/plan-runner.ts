import type { ScheduleStore } from "./schedule.ts"
import type { MainContext } from "./compaction.ts"
import type Anthropic from "@anthropic-ai/sdk"
import { ModelOutputLimitError, PlanValidationError, RequestLimitError, ToolCallError } from "./errors.ts"
import { readAnswer, requestModel, type ModelConfig, type ModelResponse, type StreamOutput } from "./model.ts"
import { maxTasks, parsePlan, planTool, type Plan } from "./plan.ts"
import { analysisPrompt, finalPrompt, plannerPrompt } from "./prompts.ts"
import { executePlan, maxRetries, withRetries } from "./scheduler.ts"
import { querySchedules } from "./tools/schedules.ts"

const requestLimit = (maxTasks + 2) * (1 + maxRetries)

type PlannedCall = {
  plan: Plan
  call: Anthropic.ToolUseBlock
  content: ModelResponse["content"]
}

export async function runPlan(
  main: MainContext,
  messages: Anthropic.MessageParam[],
  signal: AbortSignal,
  schedules: ScheduleStore,
  output?: StreamOutput
): Promise<string> {
  const { turn } = main
  const progress = output?.progress ?? ((): void => {})
  let requests = 0
  async function request(history: Anthropic.MessageParam[], config: ModelConfig): Promise<ModelResponse> {
    if (requests >= requestLimit) throw new RequestLimitError(`计划已达到 ${requestLimit} 次模型请求上限。`)
    requests++
    return config.stage === "analysis" ? requestModel(history, config) : main.request(history, config)
  }

  let planningMessages = messages
  const { plan, call, content } = await withRetries<PlannedCall>("生成计划", signal, progress, async (attempt): Promise<PlannedCall> => {
    const response = await request(planningMessages, {
      signal,
      turn, stage: "planner", attempt: attempt + 1,
      system: plannerPrompt,
      tools: [planTool],
      toolChoice: { type: "tool", name: planTool.name }
    })
    if (response.stop_reason === "max_tokens") throw new ModelOutputLimitError("计划输出达到长度上限。")
    const calls = response.content.filter((block): block is Anthropic.ToolUseBlock => block.type === "tool_use")
    const call = calls[0]
    if (response.stop_reason !== "tool_use" || calls.length !== 1 || call.name !== planTool.name || !call.id) {
      throw new ToolCallError("请单独调用一次 create_plan。")
    }
    try {
      return { plan: parsePlan(call.input), call, content: response.content }
    } catch (error) {
      if (!(error instanceof PlanValidationError)) throw error
      output?.planRejected?.(attempt + 1, call.input)
      planningMessages = [
        ...messages,
        { role: "assistant", content: response.content },
        { role: "user", content: [{
          type: "tool_result", tool_use_id: call.id, is_error: true,
          content: `${error.message}请保留其他合法任务，修正错误后重新调用 ${planTool.name} 提交完整计划。`
        }] }
      ]
      throw error
    }
  })

  const results = await executePlan(plan, async (task, inputs, active, attempt): Promise<string> => {
    if (task.type === "tool") return querySchedules(schedules, task.input, active)
    const context = { goal: plan.goal, instruction: task.instruction, inputs }
    const response = await request([{ role: "user", content: JSON.stringify(context) }], {
      signal: active,
      turn, stage: "analysis", taskId: task.id, attempt: attempt + 1,
      system: analysisPrompt
    })
    return readAnswer(response)
  }, signal, progress)

  const finalMessages: Anthropic.MessageParam[] = [
    ...messages,
    { role: "assistant", content },
    { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: JSON.stringify(results) }] }
  ]
  return withRetries<string>("生成最终回答", signal, progress, async (attempt): Promise<string> => {
    const response = await request(finalMessages, {
      turn, stage: "final", attempt: attempt + 1,
      system: finalPrompt,
      signal,
      output
    })
    return readAnswer(response)
  })
}
