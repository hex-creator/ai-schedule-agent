import type Anthropic from "@anthropic-ai/sdk"
import { contextRatios, modelLimits, type ModelLimits } from "./config.ts"
import { ConfigurationError, ContextBudgetError } from "./errors.ts"

export type ModelPrompt = {
  system: string
  tools?: Anthropic.Tool[]
  toolChoice?: Anthropic.ToolChoice
  outputConfig?: { format: Anthropic.JSONOutputFormat }
}

export function estimateText(text: string): number {
  let quarters = 0
  for (const character of text) quarters += character.charCodeAt(0) < 128 ? 1 : 6
  return Math.ceil(quarters / 4)
}

type ResultBlock = Exclude<Anthropic.ToolResultBlockParam["content"], string | undefined>[number]

function estimateBlock(block: Anthropic.ContentBlockParam | ResultBlock): number {
  if (block.type === "text" && !block.citations) return estimateText(block.text)
  if (block.type === "image") return 3000
  if (block.type === "document" && (block.source.type === "base64" || block.source.type === "url")) return 25800
  if (block.type === "tool_result" && Array.isArray(block.content)) {
    const { content, ...metadata } = block
    return estimateText(JSON.stringify(metadata)) + content.reduce((sum, part): number => sum + estimateBlock(part), 0)
  }
  return estimateText(JSON.stringify(block))
}

export function estimateMessage(message: Anthropic.MessageParam): number {
  const content = message.content
  return 5 + (typeof content === "string" ? estimateText(content)
    : content.reduce((sum, block): number => sum + estimateBlock(block), 0))
}

export function estimateInput(messages: readonly Anthropic.MessageParam[], prompt: ModelPrompt): number {
  let total = estimateText(prompt.system)
  if (prompt.tools) total += estimateText(JSON.stringify(prompt.tools))
  if (prompt.toolChoice) total += estimateText(JSON.stringify(prompt.toolChoice))
  if (prompt.outputConfig) total += estimateText(JSON.stringify(prompt.outputConfig))
  for (const message of messages) total += estimateMessage(message)
  return total
}

export function getModelLimits(model: string | undefined): ModelLimits {
  if (!model) throw new ConfigurationError("请设置 ANTHROPIC_MODEL。")
  const limits = Object.hasOwn(modelLimits, model) ? modelLimits[model] : undefined
  if (!limits || !Number.isSafeInteger(limits.contextWindow) || limits.contextWindow <= 0 ||
      !Number.isSafeInteger(limits.maxOutputTokens) || limits.maxOutputTokens <= 0) {
    throw new ConfigurationError("请在 src/config.ts 为当前模型配置有效的上下文容量和输出上限。")
  }
  return limits
}

export function thresholds(limits: ModelLimits): { triggerTokens: number, targetTokens: number, hardLimitTokens: number } {
  return {
    triggerTokens: Math.ceil(limits.contextWindow * contextRatios.trigger),
    targetTokens: Math.floor(limits.contextWindow * contextRatios.target),
    hardLimitTokens: Math.floor(limits.contextWindow * contextRatios.hardLimit)
  }
}

export function inputLimit(limits: ModelLimits): number {
  return thresholds(limits).hardLimitTokens - 1
}

export function outputLimit(limits: ModelLimits, input: number): number {
  const limit = inputLimit(limits)
  if (input > limit) {
    throw new ContextBudgetError(`预计输入 ${input} Token，超过可用上限 ${Math.max(0, limit)}。请缩小问题范围或减少本轮查询内容。`)
  }
  return Math.min(limits.maxOutputTokens, thresholds(limits).hardLimitTokens - input)
}
