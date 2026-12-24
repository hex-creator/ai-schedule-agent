import { createHash } from "node:crypto"
import type Anthropic from "@anthropic-ai/sdk"
import type { ModelLimits } from "./config.ts"
import type { Message } from "./context-manager.ts"
import { AgentError, ContextBudgetError, RetryExhaustedError, SummaryValidationError } from "./errors.ts"
import type { LogSession, TurnLog } from "./logging/session.ts"
import { readAnswer, requestModel, type ModelConfig, type ModelResponse, type StreamOutput } from "./model.ts"
import { compactionPrompt, summaryRules } from "./prompts.ts"
import { withRetries } from "./scheduler.ts"
import { parseSummary, summaryMessages, summarySchema, type Checkpoint } from "./summary.ts"
import { withSystemReminder } from "./system-reminder.ts"
import { type ModelPrompt, estimateInput, estimateMessage, estimateText, getModelLimits, inputLimit, thresholds } from "./token-budget.ts"

type Batch = { through: number, messages: Message[], removedTokens: number }
type BatchResult = { checkpoint: Checkpoint, saved: number }
type CompactionConfig = Pick<ModelConfig, "signal" | "system"> & { stage: ModelConfig["stage"] | "manual" }
type Prompt = Pick<ModelConfig, "system" | "tools">
type ContextOutput = Pick<StreamOutput, "contextUsage" | "compactionStart" | "modelStart" | "retainedInput">
export type Compression = {
  stage: CompactionConfig["stage"]
  beforeTokens: number
  afterTokens: number
  compressedTurns: number
  failureCode?: string
}

export type BudgetStats = ReturnType<typeof thresholds> & {
  contextWindow: number
  totalTurns: number
  summarizedTurns: number
  compactions: Compression[]
  blocked?: { stage: string, estimatedInputTokens: number, inputLimitTokens: number }
}

const checkpoints = new WeakMap<LogSession, { checkpoint: Checkpoint, digest: string }>()
const compactionInput = {
  system: compactionPrompt,
  outputConfig: { format: { type: "json_schema" as const, schema: summarySchema } }
}

function estimateAgentInput(messages: readonly Anthropic.MessageParam[], prompt: ModelPrompt): number {
  return estimateInput(messages, { ...prompt, system: withSystemReminder(prompt.system) })
}

function digest(history: readonly Message[], through: number): string {
  const hash = createHash("sha256")
  for (let i = 0; i < through * 2; i++) hash.update(JSON.stringify(history[i]))
  return hash.digest("hex")
}

function batchFor(
  history: readonly Message[], previous: Checkpoint | undefined, reduction: number, limits: ModelLimits
): Batch {
  const start = previous?.through ?? 0
  const previousSummary = previous?.summary ?? null
  const { triggerTokens } = thresholds(limits)
  const turns: { turn: number, user: string, assistant: string }[] = []
  let cost = estimateAgentInput([{ role: "user", content: JSON.stringify({ previousSummary, turns }) }], compactionInput)
  let removedTokens = 0
  for (let i = start * 2; i < history.length; i += 2) {
    const user = history[i]
    const assistant = history[i + 1]
    const row = { turn: i / 2 + 1, user: user.content, assistant: assistant.content }
    const next = cost + estimateText(JSON.stringify(row)) + 1
    if (turns.length && next > triggerTokens) break
    turns.push(row)
    cost = next
    removedTokens += estimateMessage(user) + estimateMessage(assistant)
    if (removedTokens >= reduction) break
  }
  const messages: Message[] = [{ role: "user", content: JSON.stringify({ previousSummary, turns }) }]
  const input = estimateAgentInput(messages, compactionInput)
  if (input > inputLimit(limits)) throw new ContextBudgetError("单轮历史与已有摘要超出压缩预算，请缩小输入范围。")
  return { through: start + turns.length, messages, removedTokens }
}

function summaryCost(system: string, checkpoint?: Checkpoint): number {
  if (!checkpoint) return 0
  return estimateInput(summaryMessages(checkpoint), { system: system + "\n" + summaryRules }) - estimateText(system)
}

export class HistoryContext {
  readonly turn: TurnLog
  private readonly history: Message[]
  private readonly session: LogSession
  protected readonly limits: ModelLimits
  protected readonly stats: BudgetStats
  protected readonly output?: ContextOutput
  private checkpoint?: Checkpoint

  constructor(history: readonly Message[], session: LogSession, turn: TurnLog, output?: ContextOutput) {
    this.history = history.map(({ role, content }): Message => ({ role, content }))
    this.session = session
    this.turn = turn
    this.output = output
    this.limits = getModelLimits(process.env.ANTHROPIC_MODEL)
    const cached = checkpoints.get(session)
    if (cached && cached.checkpoint.through * 2 <= this.history.length &&
        digest(this.history, cached.checkpoint.through) === cached.digest) {
      this.checkpoint = cached.checkpoint
    } else {
      checkpoints.delete(session)
    }
    this.stats = {
      ...thresholds(this.limits), contextWindow: this.limits.contextWindow,
      totalTurns: this.history.length / 2, summarizedTurns: this.checkpoint?.through ?? 0, compactions: []
    }
    turn.contextBudget = this.stats
  }

  private async summarize(
    previous: Checkpoint | undefined, batch: Batch, config: CompactionConfig
  ): Promise<BatchResult> {
    const { signal, system } = config
    const before = summaryCost(system, previous) + batch.removedTokens
    return withRetries<BatchResult>("压缩历史", signal, (): void => {}, async (attempt): Promise<BatchResult> => {
      this.output?.compactionStart?.()
      const response = await requestModel(batch.messages, {
        stage: "compaction", turn: this.turn, signal, ...compactionInput, attempt: attempt + 1
      })
      const summary = parseSummary(readAnswer(response), batch.through, previous)
      const next = { through: batch.through, summary }
      const saved = before - summaryCost(system, next)
      if (saved <= 0) {
        throw new SummaryValidationError("新摘要未缩短上下文。")
      }
      return { checkpoint: next, saved }
    })
  }

  protected async compact(before: number, target: number, config: CompactionConfig): Promise<Compression> {
    const record: Compression = { stage: config.stage, beforeTokens: before, afterTokens: before, compressedTurns: 0 }
    this.stats.compactions.push(record)
    let next = this.checkpoint
    let estimate = before
    try {
      while (estimate > target && (next?.through ?? 0) < this.stats.totalTurns) {
        const batch = batchFor(this.history, next, estimate - target, this.limits)
        const result = await this.summarize(next, batch, config)
        config.signal.throwIfAborted()
        estimate -= result.saved
        next = result.checkpoint
      }
      if (next && next !== this.checkpoint) {
        checkpoints.set(this.session, { checkpoint: next, digest: digest(this.history, next.through) })
        record.compressedTurns = next.through - this.stats.summarizedTurns
        record.afterTokens = estimate
        this.stats.summarizedTurns = next.through
        this.checkpoint = next
      }
    } catch (error) {
      const cause = error instanceof RetryExhaustedError ? error.cause : error
      record.failureCode = config.signal.aborted ? "ABORTED" : cause instanceof AgentError ? cause.code : "UNKNOWN"
      config.signal.throwIfAborted()
      if (config.stage === "manual" || !(error instanceof RetryExhaustedError || error instanceof ContextBudgetError)) throw error
    }
    return record
  }

  protected prepare(current: Anthropic.MessageParam[], system: string): { messages: Anthropic.MessageParam[], system: string } {
    return {
      messages: [...summaryMessages(this.checkpoint), ...this.history.slice(this.stats.summarizedTurns * 2), ...current],
      system: this.checkpoint ? system + "\n" + summaryRules : system
    }
  }

  protected retainedTokens(prompt: Prompt, current: Message[]): number {
    const { messages, system } = this.prepare(current, prompt.system)
    return messages.length ? estimateAgentInput(messages, { ...prompt, system }) : 0
  }

  async compactAll(prompt: Prompt, signal: AbortSignal): Promise<Compression | undefined> {
    signal.throwIfAborted()
    if (this.stats.summarizedTurns === this.stats.totalTurns) return
    const before = this.retainedTokens(prompt, [])
    const result = await this.compact(before, 0, { stage: "manual", signal, system: prompt.system })
    this.output?.contextUsage?.(result.afterTokens / this.limits.contextWindow)
    return result
  }
}

export class MainContext extends HistoryContext {
  readonly question: Message
  private firstRequest = true
  private failed = false

  constructor(messages: readonly Message[], session: LogSession, turn: TurnLog, output?: StreamOutput) {
    super(messages.slice(0, -1), session, turn, output)
    this.question = { role: "user", content: messages[messages.length - 1].content }
  }

  reportRetainedUsage(prompt: Prompt, answer?: string): void {
    if (!this.output?.contextUsage) return
    const content = this.output.retainedInput?.(this.question.content) ?? this.question.content
    const turn: Message[] = answer === undefined ? [] : [{ role: "user", content }, { role: "assistant", content: answer }]
    const tokens = this.retainedTokens(prompt, turn)
    this.output.contextUsage(tokens / this.limits.contextWindow)
  }

  async request(current: Anthropic.MessageParam[], config: ModelConfig): Promise<ModelResponse> {
    config.signal.throwIfAborted()
    const limit = inputLimit(this.limits)
    const fixed = estimateAgentInput(current, config)
    let input = this.prepare(current, config.system)
    const estimate = estimateAgentInput(input.messages, { ...config, system: input.system })
    this.output?.contextUsage?.(estimate / this.limits.contextWindow)
    const trigger = this.firstRequest && estimate >= this.stats.triggerTokens
    this.firstRequest = false
    if ((trigger || estimate > limit) && fixed <= limit && !this.failed && this.stats.summarizedTurns < this.stats.totalTurns) {
      const result = await this.compact(estimate, Math.min(limit, this.stats.targetTokens), config)
      this.failed = result.failureCode !== undefined
      input = this.prepare(current, config.system)
      this.output?.contextUsage?.(estimateAgentInput(input.messages, { ...config, system: input.system }) / this.limits.contextWindow)
    }
    if (config.stage === "planner") this.output?.modelStart?.()
    return requestModel(input.messages, { ...config, system: input.system })
  }
}
