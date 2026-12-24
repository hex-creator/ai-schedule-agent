import { createStore, type StoreApi } from "zustand/vanilla"
import type { AgentEvent, Dispatcher } from "@schedule/protocol"
import { commands, cleared, commandAction, help, notice, unknown } from "./commands.ts"
import { characters, empty, type Editor } from "./editor.ts"
import { createPlanStatus } from "./plan-status.ts"
import { formatToolStatus } from "./tool-status.ts"

type Prompt = Extract<AgentEvent, { type: "question.requested" | "approval.requested" }>
export type Message = { kind: "user" | "assistant" | "info" | "error" | "tool", text: string }
export type State = {
  messages: Message[]
  draft: Editor
  history: string[]
  index: number
  saved: Editor
  menu: number
  top?: number
  unread: boolean
  fraction: number
  running: boolean
  waiting: string
  queue: string[]
  prompt?: Prompt
  answer: Editor
  choice: number
  preview: number
}

export function initial(): State {
  return {
    messages: [], draft: empty, history: [], index: -1, saved: empty, menu: 0,
    top: undefined, unread: false, fraction: 0, running: false, waiting: "", queue: [],
    prompt: undefined, answer: empty, choice: 0, preview: 0
  }
}

export function suggestions(state: State): typeof commands {
  if (state.prompt || state.menu < 0 || !state.draft.text.startsWith("/")) return []
  return commands.filter((command): boolean => command.name.startsWith(state.draft.text))
}

export class Chat {
  readonly store: StoreApi<State> = createStore<State>((): State => initial())
  readonly model: string
  private readonly session: Dispatcher
  private readonly exit: () => void
  private active?: AbortController
  private stream = -1
  private compact = false
  private plan = this.createPlan()

  constructor(session: Dispatcher, exit: () => void, model = "模型未配置") {
    this.model = model
    this.session = session
    this.exit = exit
  }

  private createPlan(): ReturnType<typeof createPlanStatus> {
    const rows: number[] = []
    return createPlanStatus({
      columns: (): number => Number.MAX_SAFE_INTEGER,
      append: (text): void => {
        rows.push(this.store.getState().messages.length)
        this.append("tool", text)
      },
      replace: (up, text): void => this.replace(rows[rows.length - up], text)
    })
  }

  private append(kind: Message["kind"], text: string): void {
    this.store.setState((s): Partial<State> => ({
      messages: [...s.messages, { kind, text }], unread: s.top !== undefined
    }))
  }

  private replace(index: number, text: string): void {
    this.store.setState((s): Partial<State> => ({
      messages: s.messages.with(index, { ...s.messages[index], text }), unread: s.top !== undefined
    }))
  }

  play(all = false): void {
    const { queue, messages, running } = this.store.getState()
    if (!queue.length || this.stream < 0) return
    const count = all ? queue.length : Math.ceil(queue.length / (running ? 65 : 32))
    this.replace(this.stream, messages[this.stream].text + queue.slice(0, count).join(""))
    this.store.setState({ queue: queue.slice(count) })
  }

  private finishText(): void {
    this.play(true)
    this.stream = -1
  }

  receive(event: AgentEvent): void {
    const set = this.store.setState
    switch (event.type) {
      case "turn.started": return
      case "context.usage": return set({ fraction: event.fraction })
      case "model.started":
        this.finishText()
        return set({ waiting: "正在请求模型" })
      case "compaction.started": return set({ waiting: "正在压缩历史对话" })
      case "tool.started":
        this.finishText()
        return set({ waiting: event.name === "askUserQuestion" ? "" : "正在调用工具 " + event.name })
      case "tool.result":
        if (!["plan_and_execute", "askUserQuestion"].includes(event.name)) {
          this.finishText()
          this.append("tool", formatToolStatus(event.name, event.input, event.result, Number.MAX_SAFE_INTEGER))
        }
        return set({ waiting: "" })
      case "plan.progress":
        set({ waiting: "" })
        return this.plan.progress(event.progress)
      case "answer.delta":
        if (!event.text) return
        if (this.stream < 0) {
          this.stream = this.store.getState().messages.length
          this.append("assistant", "")
        }
        return set((s): Partial<State> => ({ waiting: "", queue: s.queue.concat(characters(event.text)) }))
      case "output.ended": return
      case "answer.local":
        this.finishText()
        set({ waiting: "" })
        return this.append("assistant", event.text)
      case "question.requested":
      case "approval.requested":
        this.finishText()
        return set({ prompt: event, waiting: "", choice: 0, answer: empty, preview: 0 })
      case "turn.cancelled":
      case "turn.failed":
        this.plan.stop()
        set({ queue: [], prompt: undefined, waiting: "" })
        this.stream = -1
        break
      case "turn.completed": set({ waiting: "" }); break
    }
    const message = notice(event, this.compact)
    if (message) this.append(event.type === "turn.failed" ? "error" : "info", message)
  }

  interrupt(): void {
    const s = this.store.getState()
    if (s.running) this.active?.abort()
    else if (s.queue.length) this.finishText()
    else if (s.draft.text) this.store.setState({ draft: empty, menu: 0, index: -1 })
    else this.exit()
  }

  async respond(cancel: boolean): Promise<void> {
    const { prompt, answer, choice } = this.store.getState()
    if (!prompt) return
    const { turnId, requestId } = prompt
    this.store.setState({ prompt: undefined })
    if (prompt.type === "approval.requested") {
      await this.session.dispatch({ type: "approve", approved: !cancel && choice === 1, turnId, requestId })
    } else {
      const typed = answer.text.trim()
      const options = prompt.question.options
      const selected = /^[1-5]$/.test(typed) ? options?.[Number(typed) - 1] : undefined
      const text = cancel ? undefined : selected || typed || options?.[choice]
      this.append("assistant", prompt.question.question)
      if (text) this.append("user", text)
      else this.append("info", "已跳过")
      await this.session.dispatch({ type: "answer", answer: text, turnId, requestId })
    }
  }

  async send(content: string): Promise<void> {
    const s = this.store.getState()
    if (!content || s.running || s.queue.length) return
    const action = commandAction(content)
    this.compact = action === "compact"
    this.stream = -1
    this.plan = this.createPlan()
    this.active = new AbortController()
    this.store.setState({
      running: true, top: undefined, unread: false, draft: empty, menu: 0,
      history: [content, ...s.history].slice(0, 100), index: -1
    })
    let reported = false
    try {
      if (content.startsWith("/") && !this.compact) {
        await this.session.dispatch({ type: action === "clear" ? "clear" : "dismiss" })
        if (action === "exit") return this.exit()
        if (action === "clear") this.store.setState(initial())
        this.append("info", action === "clear" ? cleared : action === "help" ? help : unknown)
        return
      }
      this.append("user", content)
      await this.session.dispatch(this.compact ? { type: "compact" } : { type: "chat", content }, (event): void => {
        if (event.type === "turn.cancelled" || event.type === "turn.failed") reported = true
        this.receive(event)
      }, this.active.signal)
    } catch {
      if (!reported) this.append("error", "无法执行当前操作。")
    } finally {
      this.active = undefined
      this.store.setState({ running: false, waiting: "", prompt: undefined })
    }
  }
}
