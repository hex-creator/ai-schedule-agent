import { PendingApprovals } from "./tools/pending-approval.ts"
import { randomUUID } from "node:crypto"
import type { AgentCommand, AgentEvent, EventData, InteractionReply, TurnCommand } from "@schedule/protocol"
import { compactHistory, reply } from "./agent.ts"
import { ContextManager } from "./context-manager.ts"
import { AgentError, errorMessage, SessionBusyError, SessionClosedError, StaleInteractionError } from "./errors.ts"
import { ScheduleStore } from "./schedule.ts"
import { LogSession } from "./logging/session.ts"
import type { StreamOutput } from "./model.ts"

type Options = {
  log?: LogSession
  schedules?: ScheduleStore
  interactive?: boolean
  debugPlan?: boolean
}

type Listener = (event: AgentEvent) => void | Promise<void>
type Pending = {
  requestId: string
  type: InteractionReply["type"]
  resolve(value: InteractionReply): void
}

export class AgentSession {
  private readonly approvals = new PendingApprovals()
  private readonly history = new ContextManager()
  private readonly schedules: ScheduleStore
  private readonly options: Options
  private log: LogSession
  private active?: { id: string, controller: AbortController }
  private pending?: Pending
  private closed = false

  constructor(options: Options = {}) {
    this.options = options
    this.schedules = options.schedules ?? new ScheduleStore()
    this.log = options.log ?? new LogSession()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.active?.controller.abort()
    if (!this.active) this.release()
  }

  private release(): void {
    this.approvals.clear()
    this.history.clear()
    if (!this.options.schedules) this.schedules.close()
  }

  async dispatch(command: AgentCommand, onEvent: Listener = (): void => {}, signal?: AbortSignal): Promise<void> {
    if (this.closed) throw new SessionClosedError("会话已关闭。")
    if (command.type === "cancel" || command.type === "answer" || command.type === "approve") {
      const active = this.active
      if (!active || active.id !== command.turnId || active.controller.signal.aborted) {
        throw new StaleInteractionError("当前轮次已失效。")
      }
      if (command.type === "cancel") {
        active.controller.abort()
        return
      }
      const pending = this.pending
      if (!pending || pending.requestId !== command.requestId || pending.type !== command.type) {
        throw new StaleInteractionError("交互请求无效或已处理。")
      }
      this.pending = undefined
      pending.resolve(command)
      return
    }
    if (this.active) throw new SessionBusyError("请等待本轮结束或先中止本轮。")
    if (command.type !== "chat") this.approvals.clear()
    if (command.type === "clear") {
      this.history.clear()
      this.log = new LogSession(this.log.write)
      return
    }
    if (command.type !== "chat" && command.type !== "compact") return
    const controller = new AbortController()
    const abort = (): void => controller.abort(signal?.reason)
    signal?.throwIfAborted()
    signal?.addEventListener("abort", abort, { once: true })
    const turnId = randomUUID()
    this.active = { id: turnId, controller }
    try {
      await this.run(command, turnId, controller.signal, onEvent)
    } finally {
      signal?.removeEventListener("abort", abort)
      this.pending = undefined
      this.active = undefined
      if (this.closed) this.release()
    }
  }

  private async request(
    type: InteractionReply["type"], signal: AbortSignal, notify: (requestId: string) => void | Promise<void>
  ): Promise<InteractionReply> {
    signal.throwIfAborted()
    const requestId = randomUUID()
    const { promise, resolve, reject } = Promise.withResolvers<InteractionReply>()
    this.pending = { type, requestId, resolve }
    const abort = (): void => {
      this.pending = undefined
      reject(new DOMException("交互已中止。", "AbortError"))
    }
    signal.addEventListener("abort", abort, { once: true })
    try {
      Promise.resolve(notify(requestId)).catch(reject)
      const response = await promise
      signal.throwIfAborted()
      return response
    } finally {
      this.pending = undefined
      signal.removeEventListener("abort", abort)
    }
  }

  private async run(command: TurnCommand, turnId: string, signal: AbortSignal, onEvent: Listener): Promise<void> {
    let sequence = 0
    const emit = (data: EventData): void | Promise<void> =>
      onEvent({ ...data, sessionId: this.log.id, turnId, sequence: ++sequence })
    const notify = (data: EventData): void => {
      const delivery = emit(data)
      delivery?.catch((cause: unknown): void => {
        if (this.active?.id === turnId) this.active.controller.abort(cause)
      })
    }
    const supplements: { question: string, answer: string }[] = []
    const retainedInput = (original: string): string =>
      supplements.length ? original + "\n本轮补充信息：" + JSON.stringify(supplements) : original
    const output: StreamOutput = {
      signal,
      retainedInput,
      askUserQuestion: this.options.interactive ? async (question): Promise<string | undefined> => {
        const response = await this.request("answer", signal, (requestId): void | Promise<void> =>
          emit({ type: "question.requested", requestId, question }))
        const answer = response.type === "answer" ? response.answer?.trim() : undefined
        if (answer) supplements.push({ question: question.question, answer })
        return answer
      } : undefined,
      confirmTool: this.options.interactive ? async (preview, _, label): Promise<boolean> => {
        const response = await this.request("approve", signal, (requestId): void | Promise<void> =>
          emit({ type: "approval.requested", requestId, preview, label }))
        return response.type === "approve" && response.approved === true
      } : undefined,
      write: (text): void | Promise<void> => emit({ type: "answer.delta", text }),
      end: (): void => { notify({ type: "output.ended" }) },
      localAnswer: (text): void => { notify({ type: "answer.local", text }) },
      contextUsage: (fraction): void => { notify({ type: "context.usage", fraction }) },
      progress: (progress): void => { notify({ type: "plan.progress", progress }) },
      planRejected: (attempt, input): void => {
        if (this.options.debugPlan) notify({ type: "plan.rejected", attempt, input })
      },
      compactionStart: (): void => { notify({ type: "compaction.started" }) },
      modelStart: (): void => { notify({ type: "model.started" }) },
      toolStart: (name): void => { notify({ type: "tool.started", name }) },
      toolResult: (name, input, result, callId): void => { notify({ type: "tool.result", name, input, result, callId }) }
    }
    let terminal: EventData
    try {
      await emit({ type: "turn.started", action: command.type })
      if (command.type === "compact") {
        const summary = await compactHistory(this.history.buildMessages(), output, this.log, turnId)
        signal.throwIfAborted()
        terminal = { type: "turn.completed", action: "compact", summary }
      } else {
        const answer = await reply(this.history.buildMessages(command.content), output, this.log, this.schedules, turnId,
          this.options.interactive ? undefined : this.approvals)
        signal.throwIfAborted()
        this.history.rememberTurn(retainedInput(command.content), answer)
        terminal = { type: "turn.completed", action: "chat", answer }
      }
    } catch (cause) {
      this.approvals.clear()
      const code = cause instanceof AgentError ? cause.code : "UNEXPECTED_ERROR"
      if (!signal.aborted) this.log.write("error", {
        event: "turn.failed", sessionId: this.log.id, turnId, errorCode: code
      }, { message: errorMessage(cause) })
      await emit(signal.aborted ? { type: "turn.cancelled" } : { type: "turn.failed", code, message: errorMessage(cause) })
      throw cause
    }
    await emit(terminal)
  }
}
