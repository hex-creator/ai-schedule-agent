import { LogSession } from "./logging/session.ts"
import type Anthropic from "@anthropic-ai/sdk"
import { HistoryContext, MainContext, type Compression } from "./compaction.ts"
import { AgentLoopContext, validateHistory, type Message } from "./context-manager.ts"
import { setImmediate } from "node:timers/promises"
import {
  ScheduleValidationError, ScheduleNotFoundError, ScheduleConflictError, ScheduleStorageError,
  RequestLimitError, RetryExhaustedError, ToolCallError
} from "./errors.ts"
import { agentInput, type LoopState } from "./agent-input.ts"
import { ScheduleStore } from "./schedule.ts"
import { readAnswer, type StreamOutput } from "./model.ts"
import { executePlanTool, planAndExecuteTool, validatePlanGoal } from "./tools/plan-and-execute.ts"
import { askUserQuestion, questionTool, type AskUserQuestion } from "./tools/ask-user-question.ts"
import type { PendingApprovals } from "./tools/pending-approval.ts"
import { queryTool, querySchedules, TurnWrites } from "./tools/schedules.ts"

export type { Message } from "./context-manager.ts"

const maxModelRequests = 10

const defaultSession = new LogSession()
const schedulesBySession = new WeakMap<LogSession, ScheduleStore>()

function schedulesFor(session: LogSession): ScheduleStore {
  const existing = schedulesBySession.get(session)
  if (existing) return existing
  const schedules = new ScheduleStore()
  schedulesBySession.set(session, schedules)
  return schedules
}

async function localAnswer(answer: string, output?: StreamOutput): Promise<string> {
  if (output?.localAnswer) output.localAnswer(answer)
  else if (output) {
    await output.write(answer)
    output.end()
  }
  return answer
}

export async function compactHistory(
  history: readonly Message[],
  output?: Pick<StreamOutput, "signal" | "contextUsage" | "compactionStart" | "askUserQuestion">,
  session: LogSession = defaultSession,
  turnId?: string
): Promise<Compression | undefined> {
  const signal = output?.signal ?? new AbortController().signal
  signal.throwIfAborted()
  if (history.length === 0) return
  const turn = session.startTurn(turnId)
  try {
    validateHistory(history, "assistant")
    const context = new HistoryContext(history, session, turn, output)
    const result = await context.compactAll(agentInput(Boolean(output?.askUserQuestion)), signal)
    turn.finish("success")
    return result
  } catch (error) {
    turn.finish(signal.aborted ? "aborted" : "failed")
    throw error
  }
}

export async function reply(
  messages: readonly Message[],
  output?: StreamOutput,
  session: LogSession = defaultSession,
  schedules: ScheduleStore = schedulesFor(session),
  turnId?: string,
  pending?: PendingApprovals
): Promise<string> {
  const signal = output?.signal ?? new AbortController().signal
  const turn = session.startTurn(turnId)
  let context: MainContext | undefined
  let answer: string | undefined
  try {
    signal.throwIfAborted()
    validateHistory(messages)
    context = new MainContext(messages, session, turn, output)
    const local = pending?.consume(context.question.content)
    answer = local === undefined
      ? await runAgentLoop(context, schedules, signal, output, pending)
      : await localAnswer(local, output)
    signal.throwIfAborted()
    if (local === undefined && pending?.preview) {
      const preview = await localAnswer(pending.preview, output)
      answer += "\n" + preview
    }
    turn.finish("success")
    return answer
  } catch (error) {
    turn.finish(signal.aborted ? "aborted" : "failed")
    throw error
  } finally {
    context?.reportRetainedUsage(agentInput(Boolean(output?.askUserQuestion)), answer)
  }
}

async function runAgentLoop(
  context: MainContext, schedules: ScheduleStore, signal: AbortSignal, output?: StreamOutput, pending?: PendingApprovals
): Promise<string> {
  const loop = new AgentLoopContext([context.userMessage(context.question.content)])
  const state: LoopState = {}
  const writes = new TurnWrites()
  const supplements: { question: string, answer: string }[] = []
  const ask = output?.askUserQuestion
  const collectAnswer: AskUserQuestion | undefined = ask && (async (request, active): Promise<string | undefined> => {
    const answer = await ask(request, active)
    if (answer?.trim()) supplements.push({ question: request.question, answer: answer.trim() })
    return answer
  })
  for (let round = 1; round <= maxModelRequests; round++) {
    signal.throwIfAborted()
    const prompt = agentInput(Boolean(ask), state)
    const response = await context.request(loop.build(), {
      turn: context.turn, stage: "agent_loop", signal, output, ...prompt
    })
    signal.throwIfAborted()
    const blocks = response.content
    const calls = blocks.filter((block): block is Anthropic.ToolUseBlock => block.type === "tool_use")
    if (response.stop_reason !== "tool_use") {
      if (response.stop_reason === "end_turn" && calls.length) throw new ToolCallError("结束回答时仍包含工具调用，未执行操作。")
      return readAnswer(response)
    }
    const [call] = calls
    if (!call || calls.some((entry): boolean => !entry.id) || new Set(calls.map((entry): string => entry.id)).size !== calls.length) {
      throw new ToolCallError("模型返回的工具调用缺失或编号无效。")
    }
    if (calls.length > 1 && calls.some((entry): boolean =>
      entry.name === questionTool.name || entry.name === planAndExecuteTool.name)) {
      throw new ToolCallError("追问和计划工具必须单独调用。")
    }
    const allowed = new Set(prompt.tools?.map((entry): string => entry.name))
    if (prompt.toolChoice?.type === "none" || calls.some((entry): boolean => !allowed.has(entry.name))) {
      throw new ToolCallError("当前不允许调用此工具。")
    }
    if (round === maxModelRequests) break
    if (call.name === questionTool.name) {
      const result = await askUserQuestion(call, collectAnswer, signal)
      const content = result?.content ?? "已取消追问，本轮停止。"
      output?.toolResult?.(call.name, call.input, content, call.id)
      if (!result) return localAnswer(content, output)
      loop.addToolResults(blocks, [result])
      state.clarifying = result.is_error === true
      continue
    }
    if (call.name === planAndExecuteTool.name) {
      let content: string
      let failed = false
      try {
        if (!validatePlanGoal(call.input)) throw new ToolCallError("请只传入非空字符串 goal，说明需要规划的日程查询目标。")
        content = await executePlanTool(context, call.input, signal, output, supplements, schedules)
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof RetryExhaustedError || error instanceof ToolCallError)) throw error
        failed = true
        content = JSON.stringify({ code: error.code, message: error.message })
      }
      state.readOnly = failed
      output?.toolResult?.(call.name, call.input, content, call.id)
      loop.addToolResults(blocks, [{ type: "tool_result", tool_use_id: call.id, is_error: failed, content }])
      continue
    }
    const results: Anthropic.ToolResultBlockParam[] = []
    for (const entry of calls) {
      if (results.length) await setImmediate()
      signal.throwIfAborted()
      output?.toolStart?.(entry.name)
      const result: Anthropic.ToolResultBlockParam = { type: "tool_result", tool_use_id: entry.id }
      let content: string
      try {
        if (entry.name === queryTool.name) {
          content = querySchedules(schedules, entry.input, signal)
        } else {
          content = await writes.execute(schedules, entry, signal, output?.confirmTool, pending)
        }
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof ScheduleValidationError || error instanceof ScheduleConflictError ||
          error instanceof ScheduleNotFoundError || error instanceof ScheduleStorageError || error instanceof ToolCallError)) throw error
        result.is_error = true
        content = JSON.stringify({ code: error.code, message: error.message })
        if (error instanceof ScheduleValidationError && entry.name !== queryTool.name) state.clarifying = true
      }
      signal.throwIfAborted()
      output?.toolResult?.(entry.name, entry.input, content, entry.id)
      results.push({ ...result, content })
    }
    loop.addToolResults(blocks, results)
  }
  throw new RequestLimitError("模型连续请求工具，已停止本轮对话。")
}
