import { create } from "zustand"
import { AgentClient } from "@schedule/client-sdk"
import { AgentError, commandsFor, type AgentEvent, type PlanEvent, type Task } from "@schedule/protocol"
import { path } from "@schedule/protocol/wire"

export type Prompt = Extract<AgentEvent, { type: "question.requested" | "approval.requested" }>
type Step = Task & { state: "waiting" | "running" | "done", result?: string }
type Plan = { kind: "plan", goal: string, steps: Step[], stopped?: boolean }
export type Entry =
  | { kind: "user" | "markdown" | "plain" | "note" | "error" | "boundary", text: string }
  | { kind: "tool", name: string, input: unknown, result: string }
  | { kind: "prompt", prompt: Prompt, response?: string }
  | Plan

type State = {
  status: "connecting" | "ready" | "offline"
  model: string
  draft: string
  usage: number
  entries: Entry[]
  busy: boolean
  waiting: string
  pending?: Prompt
  error: string
}

const empty = { draft: "", entries: [], usage: 0, pending: undefined, error: "", waiting: "", busy: false }
export const useChat = create<State>((): State => ({ ...empty, status: "connecting", model: "" }))
const { getState: get, setState: set } = useChat
let client: AgentClient | undefined
let active: AbortController | undefined
let generation = 0

function append(entry: Entry): void {
  set((s): Partial<State> => ({ entries: [...s.entries, entry] }))
}

function resolvePrompt(response: string, kind: "note" | "user" = "note"): void {
  const { entries, pending } = get()
  if (!pending) return
  const resolved = entries.flatMap((entry): Entry[] => {
    if (entry.kind !== "prompt" || entry.prompt !== pending) return [entry]
    if (pending.type === "approval.requested") return [{ ...entry, response }]
    return [{ kind: "plain", text: pending.question.question }, { kind, text: response }]
  })
  set({ pending: undefined, entries: resolved })
}

function finish(status: string): void {
  resolvePrompt(status)
  set((s): Partial<State> => ({
    waiting: "",
    entries: s.entries.map((entry): Entry => entry.kind === "plan" && !entry.stopped &&
      entry.steps.some((step): boolean => step.state !== "done") ? { ...entry, stopped: true } : entry)
  }))
}

export async function connect(): Promise<void> {
  const id = ++generation
  set({ status: "connecting", error: "" })
  try {
    const endpoint = new URL(path, window.location.href)
    endpoint.protocol = window.location.protocol === "https:" ? "wss:" : "ws:"
    const next = await AgentClient.connect(true, endpoint)
    if (id !== generation) return next.close()
    client = next
    next.signal.addEventListener("abort", (): void => {
      if (client !== next) return
      client = undefined
      active = undefined
      finish("连接已断开，操作已失效")
      set({ status: "offline", busy: false, error: "连接已断开。未收到写入结果时，请重连后先查询日程。" })
    }, { once: true })
    if (get().entries.length) append({ kind: "boundary", text: "新会话 · 上方消息仅供查看" })
    set({ status: "ready", model: next.model, usage: 0 })
  } catch {
    if (generation === id) set({ status: "offline", error: "无法连接 Agent 服务，请先运行 npm run server。" })
  }
}

export function disconnect(): void {
  generation++
  client?.close()
}

function progress(event: PlanEvent): void {
  if (event.type === "retry") {
    return append({ kind: "note", text: `${event.stage} · 重试 ${event.retry}/${event.maxRetries}` })
  }
  if (event.type === "plan") {
    return append({ kind: "plan", goal: event.plan.goal, steps: event.plan.tasks.map((task): Step => ({ ...task, state: "waiting" })) })
  }
  const { entries } = get()
  const index = entries.findLastIndex((entry): boolean => entry.kind === "plan")
  const plan = entries[index]
  if (plan?.kind !== "plan") return
  const steps = plan.steps.map((step): Step => {
    if (step.id !== event.task.id) return step
    return event.type === "start" ? { ...step, state: "running" } : { ...step, state: "done", result: event.result }
  })
  set({ entries: entries.with(index, { ...plan, steps }) })
}

function receive(event: AgentEvent): void {
  const { entries } = get()
  switch (event.type) {
    case "context.usage": return set({ usage: event.fraction })
    case "compaction.started": return set({ waiting: "正在压缩上下文" })
    case "model.started": return set({ waiting: "正在思考" })
    case "tool.started": return set({ waiting: "正在调用工具" })
    case "plan.progress":
      set({ waiting: "" })
      return progress(event.progress)
    case "tool.result":
      set({ waiting: "" })
      if (event.name !== "askUserQuestion") append({ kind: "tool", name: event.name, input: event.input, result: event.result })
      return
    case "answer.delta": {
      const last = entries.at(-1)
      const text = last?.kind === "markdown" ? last.text + event.text : event.text
      const entry: Entry = { kind: "markdown", text }
      set({ waiting: "", entries: last?.kind === "markdown" ? entries.with(-1, entry) : [...entries, entry] })
      return
    }
    case "answer.local":
      set({ waiting: "" })
      return append({ kind: "plain", text: event.text })
    case "approval.requested":
    case "question.requested":
      set({ waiting: "", pending: event, entries: [...entries, { kind: "prompt", prompt: event }] })
      return
    case "turn.completed":
      set({ waiting: "" })
      if (event.action === "compact") append({ kind: "note", text: event.summary
        ? `已压缩 ${event.summary.compressedTurns} 轮对话，预计用量从 ${event.summary.beforeTokens} 降至 ${event.summary.afterTokens} Token。`
        : "没有需要压缩的新对话。" })
      return
    case "turn.cancelled":
      finish("已失效")
      return append({ kind: "note", text: "已停止本轮对话。" })
    case "turn.failed":
      finish("已失效")
      return append({ kind: "error", text: event.message })
  }
}

export const commands = commandsFor("web")

export function showCommandHelp(): void {
  const text = commands.map((item): string => item.name + "  " + item.description).join("\n")
  append({ kind: "plain", text })
}

export async function run(type: "chat" | "compact" | "clear"): Promise<void> {
  const session = client
  const { draft, busy } = get()
  const content = draft.trim()
  if (!session || busy || (type === "chat" && !content)) return
  const controller = new AbortController()
  active = controller
  set({ busy: true, error: "", waiting: type === "chat" ? "正在思考" : "" })
  if (type === "chat") {
    set({ draft: "" })
    append({ kind: "user", text: content })
  }
  let reported = false
  try {
    await session.dispatch(type === "chat" ? { type, content } : { type }, (event): void => {
      if (client !== session) return
      if (event.type === "turn.cancelled" || event.type === "turn.failed") reported = true
      receive(event)
    }, controller.signal)
    if (client === session && type === "clear") set(empty)
  } catch (cause) {
    if (client === session && !reported) {
      finish("已失效")
      append({ kind: "error", text: cause instanceof AgentError ? cause.message : "操作未完成。" })
    }
  } finally {
    if (active === controller) {
      active = undefined
      set({ busy: false, waiting: "" })
    }
  }
}

export function stop(): void {
  resolvePrompt("已失效")
  active?.abort()
}

export async function respond(prompt: Prompt, value?: string | boolean): Promise<void> {
  const session = client
  if (!session || prompt !== get().pending || active?.signal.aborted) return
  const { requestId, turnId } = prompt
  try {
    if (prompt.type === "approval.requested") {
      resolvePrompt(value === true ? "已授权" : "已取消")
      await session.dispatch({ type: "approve", turnId, requestId, approved: value === true })
    } else {
      const answer = typeof value === "string" ? value.trim() || undefined : undefined
      if (answer) resolvePrompt(answer, "user")
      else resolvePrompt("已跳过")
      await session.dispatch({ type: "answer", turnId, requestId, answer })
    }
  } catch {
    if (session === client) {
      stop()
      set({ error: "未能确认操作结果，请先查询日程。" })
    }
  }
}
