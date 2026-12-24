import { LogSession } from "./logging/session.ts"
import type Anthropic from "@anthropic-ai/sdk"
import { HistoryContext, MainContext, type Compression } from "./compaction.ts"
import { AgentLoopContext, validateHistory, type Message } from "./context-manager.ts"
import { ScheduleValidationError, RequestLimitError, ToolCallError } from "./errors.ts"
import { agentInput, type LoopState } from "./agent-input.ts"
import { ScheduleStore, validQuery } from "./schedule.ts"
import { readAnswer, type StreamOutput } from "./model.ts"
import { executePlanTool, planAndExecuteTool, validatePlanGoal } from "./tools/plan-and-execute.ts"
import { askUserQuestion, questionTool, type AskUserQuestion } from "./tools/ask-user-question.ts"
import { type PendingDeletion, queryTool, querySchedules, writeSchedule, writeTools } from "./tools/schedules.ts"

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
  pending?: PendingDeletion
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
  context: MainContext, schedules: ScheduleStore, signal: AbortSignal, output?: StreamOutput, pending?: PendingDeletion
): Promise<string> {
  const { question } = context
  const loop = new AgentLoopContext([question])
  const state: LoopState = {}
  const supplements: { question: string, answer: string }[] = []
  const ask = output?.askUserQuestion
  const collectAnswer: AskUserQuestion | undefined = ask && (async (request, active): Promise<string | undefined> => {
    const answer = await ask(request, active)
    if (answer?.trim()) supplements.push({ question: request.question, answer: answer.trim() })
    return answer
  })
  for (let round = 1; round <= maxModelRequests; round++) {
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
    if (calls.length > 1 && calls.some((entry): boolean => entry.name !== queryTool.name)) {
      throw new ToolCallError("只有日程查询允许同轮调用多个工具。")
    }
    if (prompt.toolChoice?.type === "none" || !prompt.tools?.some((tool): boolean => tool.name === call.name)) {
      throw new ToolCallError("当前不允许调用此工具。")
    }
    if (writeTools.some((tool): boolean => tool.name === call.name)) {
      output?.toolStart?.(call.name)
      let result: string
      try {
        result = await writeSchedule(schedules, call.name, call.input, signal, output?.confirmTool, pending)
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof ScheduleValidationError)) throw error
        const content = JSON.stringify({ code: error.code, message: error.message })
        output?.toolResult?.(call.name, call.input, content, call.id)
        loop.addToolResults(blocks, [{ type: "tool_result", tool_use_id: call.id, is_error: true, content }])
        state.action = call.name
        state.clarifying = true
        continue
      }
      output?.toolResult?.(call.name, call.input, result, call.id)
      return localAnswer(result, output)
    }
    if (call.name === planAndExecuteTool.name && validatePlanGoal(call.input)) {
      const result = await executePlanTool(context, call.input, signal, output, supplements, schedules)
      output?.toolResult?.(call.name, call.input, result, call.id)
      return result
    }
    if (call.name === questionTool.name) {
      if (round === maxModelRequests) break
      const result = await askUserQuestion(call, collectAnswer, signal)
      const content = result?.content ?? "已取消追问，本轮停止。"
      output?.toolResult?.(call.name, call.input, content, call.id)
      if (!result) return localAnswer(content, output)
      loop.addToolResults(blocks, [result])
      state.clarifying = result.is_error === true
      continue
    }
    state.readOnly = true
    if (call.name === planAndExecuteTool.name) {
      const content = "请只传入非空字符串 goal，说明需要规划的日程查询目标。"
      output?.toolResult?.(call.name, call.input, content, call.id)
      loop.addToolResults(blocks, [{ type: "tool_result", tool_use_id: call.id, is_error: true, content }])
      continue
    }
    if (call.name !== queryTool.name) throw new ToolCallError("未注册此工具的执行方法。")
    if (calls.every((query): boolean => validQuery(query.input))) {
      const answers: string[] = []
      for (const query of calls) {
        output?.toolStart?.(query.name)
        const result = querySchedules(schedules, query.input, signal)
        output?.toolResult?.(query.name, query.input, result, query.id)
        answers.push(result)
      }
      return localAnswer(answers.join("\n\n"), output)
    }
    const results = calls.map((query): Anthropic.ToolResultBlockParam => {
      const content = validQuery(query.input)
        ? "同批其他查询参数无效，本批未执行。请修正后重新发送整批查询。"
        : "请核对日期和筛选条件，查询全部时传入 {}。"
      output?.toolResult?.(query.name, query.input, content, query.id)
      return { type: "tool_result", tool_use_id: query.id, is_error: true, content }
    })
    loop.addToolResults(blocks, results)
  }
  throw new RequestLimitError("模型连续请求工具，已停止本轮对话。")
}
