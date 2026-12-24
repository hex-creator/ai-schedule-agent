import { Ajv } from "ajv"
import { ProtocolError, type AgentCommand, type AgentEvent } from "./index.ts"

export const version = 1
export const host = "127.0.0.1"
export const path = "/agent"

export function agentPort(value?: string): number {
  if (value === undefined) return 3000
  if (!/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535) {
    throw new ProtocolError("AGENT_PORT 必须是 1 到 65535 的整数。")
  }
  return Number(value)
}

export type ClientFrame = { version: typeof version } & (
  | { type: "hello", interactive: boolean }
  | { type: "command", id: number, command: AgentCommand }
)

export type ServerFrame = { version: typeof version } & (
  | { type: "ready", model: string }
  | { type: "event", id: number, event: AgentEvent }
  | { type: "ack", id: number }
  | { type: "rejected", id: number, code: string, message: string }
)

type Fields = Record<string, object>
function object(required: Fields, optional: Fields = {}): object {
  return { type: "object", properties: { ...required, ...optional }, required: Object.keys(required), additionalProperties: false }
}

const text = { type: "string" }
const key = { ...text, minLength: 1, maxLength: 128 }
const positive = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }
const number = { type: "number", minimum: 0 }
const boolean = { type: "boolean" }
const header = { version: { const: version } }
const id = positive
const interaction = { turnId: key, requestId: key }
const command = { oneOf: [
  object({ type: { const: "chat" }, content: { ...text, pattern: "\\S" } }),
  object({ type: { enum: ["compact", "clear", "dismiss"] } }),
  object({ type: { const: "cancel" }, turnId: key }),
  object({ type: { const: "answer" }, ...interaction }, { answer: text }),
  object({ type: { const: "approve" }, ...interaction, approved: boolean })
] }

const scheduleFilter = object({}, {
  id, date: text, from: text, to: text, fromTime: text, toTime: text,
  time: text, people: text, location: text, purpose: text
})
const taskFields = { id: key, description: text, dependsOn: { type: "array", items: key } }
const task = { oneOf: [
  object({ ...taskFields, type: { const: "tool" }, tool: { const: "query_schedules" }, input: scheduleFilter }),
  object({ ...taskFields, type: { const: "llm" }, instruction: text })
] }
const progress = { oneOf: [
  object({ type: { const: "plan" }, plan: object({ goal: text, tasks: { type: "array", items: task } }) }),
  object({ type: { const: "start" }, task }),
  object({ type: { const: "complete" }, task, result: text, completed: positive }),
  object({ type: { const: "retry" }, stage: text, retry: positive, maxRetries: positive, reason: text })
] }

function event(type: AgentEvent["type"], required: Fields = {}, optional: Fields = {}): object {
  return object({ sessionId: key, turnId: key, sequence: positive, type: { const: type }, ...required }, optional)
}

const summary = object({ beforeTokens: number, afterTokens: number, compressedTurns: number }, { stage: text, failureCode: text })
const question = object({ question: text }, { options: { type: "array", items: text } })
const payload = { anyOf: [
  event("answer.delta", { text }), event("answer.local", { text }),
  event("model.started"), event("compaction.started"), event("output.ended"),
  event("turn.started", { action: { enum: ["chat", "compact"] } }),
  event("tool.started", { name: text }),
  event("tool.result", { name: text, result: text, callId: text }, { input: {} }),
  event("plan.progress", { progress }), event("plan.rejected", { attempt: positive }, { input: {} }),
  event("context.usage", { fraction: number }),
  event("question.requested", { question, requestId: key }),
  event("approval.requested", { preview: text, label: text, requestId: key }),
  event("turn.completed", { action: { const: "chat" }, answer: text }),
  event("turn.completed", { action: { const: "compact" } }, { summary }),
  event("turn.cancelled"), event("turn.failed", { code: text, message: text })
] }

const ajv = new Ajv({ ownProperties: true })
const client = ajv.compile<ClientFrame>({ oneOf: [
  object({ ...header, type: { const: "hello" }, interactive: boolean }),
  object({ ...header, type: { const: "command" }, id, command })
] })
const server = ajv.compile<ServerFrame>({ oneOf: [
  object({ ...header, type: { const: "ready" }, model: text }),
  object({ ...header, type: { const: "event" }, id, event: payload }),
  object({ ...header, type: { const: "ack" }, id }),
  object({ ...header, type: { const: "rejected" }, id, code: key, message: text })
] })

function parse(data: string): unknown {
  try {
    return JSON.parse(data)
  } catch (cause) {
    throw new ProtocolError("消息不是有效 JSON。", { cause })
  }
}

export function readClient(data: string): ClientFrame {
  const value = parse(data)
  if (!client(value)) throw new ProtocolError("客户端消息格式或版本不正确。")
  return value
}

export function readServer(data: string): ServerFrame {
  const value = parse(data)
  if (!server(value)) throw new ProtocolError("服务端消息格式或版本不正确。")
  return value
}
