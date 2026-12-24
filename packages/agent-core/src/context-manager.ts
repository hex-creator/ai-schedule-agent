import type Anthropic from "@anthropic-ai/sdk"
import { ContextValidationError } from "./errors.ts"

export type Message = {
  readonly role: "user" | "assistant"
  readonly content: string
}

export function validateHistory(messages: unknown, ending: Message["role"] = "user"): asserts messages is readonly Message[] {
  if (!Array.isArray(messages)) throw new ContextValidationError("上下文必须为消息数组。")
  for (let index = 0; index < messages.length; index++) {
    const message: unknown = messages[index]
    const expected = index % 2 === 0 ? "user" : "assistant"
    if (!message || typeof message !== "object" || !("role" in message) || message.role !== expected) {
      throw new ContextValidationError(`第 ${index + 1} 条消息的角色必须是 ${expected}。`)
    }
    if (!("content" in message) || typeof message.content !== "string" || !message.content.trim()) {
      throw new ContextValidationError(`第 ${index + 1} 条消息必须包含非空文本。`)
    }
  }
  if (ending === "user" && messages.length % 2 === 0) {
    throw new ContextValidationError(`缺少第 ${messages.length + 1} 条消息，请提供当前用户问题。`)
  }
  if (ending === "assistant" && messages.length % 2 !== 0) {
    throw new ContextValidationError(`缺少第 ${messages.length + 1} 条消息，请提供本轮回答。`)
  }
}

export class ContextManager {
  private readonly history: Message[] = []

  buildMessages(question?: string): Message[] {
    if (question === undefined) return [...this.history]
    return [...this.history, { role: "user", content: question }]
  }

  rememberTurn(question: string, answer: string): void {
    this.history.push({ role: "user", content: question }, { role: "assistant", content: answer })
  }

  clear(): void {
    this.history.length = 0
  }
}

export class AgentLoopContext {
  private readonly messages: Anthropic.MessageParam[]

  constructor(messages: readonly Message[]) {
    this.messages = [...messages]
  }

  build(): Anthropic.MessageParam[] {
    return [...this.messages]
  }

  addToolResults(blocks: Anthropic.ContentBlock[], results: Anthropic.ToolResultBlockParam[]): void {
    this.messages.push({ role: "assistant", content: blocks }, { role: "user", content: results })
  }
}
