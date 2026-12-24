import Anthropic from "@anthropic-ai/sdk"
import { AgentError, ConfigurationError, ModelOutputLimitError, ModelRequestError, ModelResponseError } from "./errors.ts"
import { withSystemReminder } from "./system-reminder.ts"
import { readModelStream } from "./model-stream.ts"
import { estimateInput, getModelLimits, inputLimit, outputLimit, type ModelPrompt } from "./token-budget.ts"
import type { CallInfo, TurnLog } from "./logging/session.ts"
import type { Progress } from "./scheduler.ts"
import type { ConfirmTool } from "./tools/executor.ts"
import type { AskUserQuestion } from "./tools/ask-user-question.ts"

export type StreamOutput = {
  askUserQuestion?: AskUserQuestion
  retainedInput?(original: string): string
  confirmTool?: ConfirmTool
  localAnswer?(text: string): void
  contextUsage?(fraction: number): void
  planRejected?(attempt: number, input: unknown): void
  compactionStart?(): void
  modelStart?(): void
  write(text: string): void | Promise<void>
  end(): void
  toolStart?(name: string): void
  toolResult?(name: string, input: unknown, result: string, callId: string): void
  progress?: Progress
  signal?: AbortSignal
}

export type ModelConnection = Partial<Record<"ANTHROPIC_BASE_URL" | "ANTHROPIC_MODEL" | "ANTHROPIC_AUTH_TOKEN" | "ANTHROPIC_API_KEY", string>>

export type ModelConfig = CallInfo & ModelPrompt & {
  connection?: ModelConnection
  turn: TurnLog
  signal: AbortSignal
  output?: StreamOutput
}

export type ModelResponse = {
  stop_reason: Anthropic.StopReason
  content: Anthropic.ContentBlock[]
}

export async function requestModel(messages: Anthropic.MessageParam[], config: ModelConfig): Promise<ModelResponse> {
  config.signal.throwIfAborted()
  const { ANTHROPIC_BASE_URL, ANTHROPIC_MODEL, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY } = config.connection ?? process.env
  if (!ANTHROPIC_MODEL || !(ANTHROPIC_AUTH_TOKEN || ANTHROPIC_API_KEY)) {
    throw new ConfigurationError("请设置 ANTHROPIC_MODEL 和 ANTHROPIC_AUTH_TOKEN 或 ANTHROPIC_API_KEY。")
  }

  const system = config.stage === "simulator" || config.stage === "judge" ? config.system : withSystemReminder(config.system)
  const estimatedInputTokens = estimateInput(messages, { ...config, system })
  const limits = getModelLimits(ANTHROPIC_MODEL)
  const inputLimitTokens = inputLimit(limits)
  if (estimatedInputTokens > inputLimitTokens && config.turn.contextBudget) {
    config.turn.contextBudget.blocked = { stage: config.stage, estimatedInputTokens, inputLimitTokens }
  }
  const outputLimitTokens = outputLimit(limits, estimatedInputTokens)
  const client = new Anthropic({
    baseURL: ANTHROPIC_BASE_URL || "https://api.anthropic.com",
    authToken: ANTHROPIC_AUTH_TOKEN || null,
    apiKey: ANTHROPIC_AUTH_TOKEN ? null : ANTHROPIC_API_KEY,
    defaultHeaders: { "anthropic-version": "2023-06-01" },
    fetchOptions: { redirect: "error" },
    maxRetries: 0
  })
  const params = {
    model: ANTHROPIC_MODEL,
    max_tokens: outputLimitTokens,
    system,
    tools: config.tools,
    tool_choice: config.toolChoice,
    output_config: config.outputConfig,
    messages
  }
  const timeoutMs = 60000
  const timeout = AbortSignal.timeout(timeoutMs)
  const options = { signal: AbortSignal.any([config.signal, timeout]), timeout: timeoutMs }
  const output = config.output
  const streamParams = { ...params, stream: true as const }
  const finish = config.turn.startRequest(config, params.model, Boolean(output), output ? streamParams : params, {
    estimatedInputTokens, inputLimitTokens, outputLimitTokens
  })
  let result: Anthropic.Message | undefined
  let partial: Anthropic.Message | undefined
  try {
    if (output) {
      output.modelStart?.()
      const events = await client.messages.create(streamParams, options)
      const stream = readModelStream(events)
      stream.on("streamEvent", (_, snapshot): void => { partial = snapshot })
      for await (const event of stream) {
        if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          await output.write(event.delta.text)
        }
      }
      result = await stream.finalMessage()
    } else {
      result = await client.messages.create(params, options)
    }
    config.signal.throwIfAborted()
    if (!Array.isArray(result?.content)) throw new ModelResponseError("模型响应缺少内容。")
    if (typeof result.stop_reason !== "string") throw new ModelResponseError("模型响应缺少停止原因。")
  } catch (cause) {
    const code: unknown = cause instanceof Anthropic.APIError ? cause.status : undefined
    const httpStatus = typeof code === "number" ? code : undefined
    const status = config.signal.aborted ? "aborted" : timeout.aborted ? "timeout"
      : partial && !result ? "interrupted" : "failed"
    const body: unknown = result ?? partial ?? (cause instanceof Anthropic.APIError ? cause.error : undefined)
    finish({
      status, httpStatus, body,
      errorCode: cause instanceof AgentError ? cause.code : config.signal.aborted ? "ABORTED" : "MODEL_REQUEST_FAILED",
      usage: body && typeof body === "object" && "usage" in body ? body.usage : undefined
    })
    config.signal.throwIfAborted()
    if (cause instanceof AgentError) throw cause
    if (timeout.aborted) throw new ModelRequestError("模型请求超时。", { cause })
    const message = typeof httpStatus === "number" ? `模型请求失败（HTTP ${httpStatus}）。` : "模型请求失败或响应流中断。"
    throw new ModelRequestError(message, { cause })
  } finally {
    output?.end()
  }
  finish({
    status: result.stop_reason === "max_tokens" ? "truncated" : "success",
    stopReason: result.stop_reason, body: result, usage: result.usage
  })
  return { stop_reason: result.stop_reason, content: result.content }
}

export function readAnswer(response: ModelResponse): string {
  if (response.stop_reason === "max_tokens") throw new ModelOutputLimitError("模型输出达到长度上限，本轮响应可能不完整。")
  if (response.stop_reason !== "end_turn") throw new ModelResponseError(`未处理的模型停止原因：${response.stop_reason}。`)
  const answer = response.content
    .filter((block): block is Anthropic.TextBlock => block.type === "text")
    .map((block): string => block.text)
    .join("\n")
    .trim()
  if (!answer) throw new ModelResponseError("模型没有返回文本。")
  return answer
}
