import type Anthropic from "@anthropic-ai/sdk"
import { ToolPermissionError } from "../errors.ts"

export type ConfirmTool = (preview: string, signal: AbortSignal, label: string) => Promise<boolean>

export type Approval = {
  preview: string
  label: string
  cancelMessage: string
  execute(): string
  dispose?(): void
  defer?(approved: () => string): string
}

export type ToolRegistration = {
  definition: Anthropic.Tool
} & (
  | { permission: "allow", execute(input: unknown, signal: AbortSignal): string | Promise<string> }
  | { permission: "ask", prepare(input: unknown): Approval | string }
  | { permission: "deny" }
)

export async function executeTool(
  tool: ToolRegistration, input: unknown, signal: AbortSignal, confirm?: ConfirmTool
): Promise<string> {
  signal.throwIfAborted()
  if (tool.permission === "allow") return tool.execute(input, signal)
  if (tool.permission !== "ask") throw new ToolPermissionError("当前策略禁止调用此工具。")
  const operation = tool.prepare(input)
  if (typeof operation === "string") return operation
  if (!confirm && operation.defer) return operation.defer(operation.execute)
  try {
    if (!confirm) return "未执行。请在支持交互式授权的客户端中重新发起操作。"
    const approved = await confirm(operation.preview, signal, operation.label)
    signal.throwIfAborted()
    return approved === true ? operation.execute() : operation.cancelMessage
  } finally {
    operation.dispose?.()
  }
}
