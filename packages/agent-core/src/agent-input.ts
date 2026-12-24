import type Anthropic from "@anthropic-ai/sdk"
import { agentPrompt, questionRules } from "./prompts.ts"
import { questionTool } from "./tools/ask-user-question.ts"
import { planAndExecuteTool } from "./tools/plan-and-execute.ts"
import { queryTool, writeTools } from "./tools/schedules.ts"
import type { ModelPrompt } from "./token-budget.ts"

export type LoopState = {
  action?: string
  clarifying?: boolean
  readOnly?: boolean
}

export function agentInput(interactive = false, state: LoopState = {}): ModelPrompt {
  const tools: Anthropic.Tool[] = []
  const rules = [agentPrompt]
  if (!state.clarifying) {
    if (!state.action) tools.push(queryTool, planAndExecuteTool)
    if (!state.readOnly) tools.push(...writeTools.filter((tool): boolean => !state.action || state.action === tool.name))
  }
  if (interactive) {
    tools.push(questionTool)
    rules.push(questionRules)
  } else if (state.clarifying) {
    return { system: "根据校验反馈，请用户补充缺项或选择一条日程。不要声称已保存。", toolChoice: { type: "none" } }
  }
  return { system: rules.join("\n"), tools, toolChoice: { type: "auto" } }
}
