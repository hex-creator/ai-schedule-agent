import { Ajv } from "ajv"
import type Anthropic from "@anthropic-ai/sdk"
import { ToolCallError } from "../errors.ts"
import { executeTool } from "./executor.ts"

import type { UserQuestion } from "@schedule/protocol"
export type { UserQuestion } from "@schedule/protocol"
export type AskUserQuestion = (request: UserQuestion, signal: AbortSignal) => Promise<string | undefined>

export const questionTool: Anthropic.Tool = {
  name: "askUserQuestion",
  description: "缺少必要信息或存在歧义时，单独向用户提一个简短问题。可提供 2 到 5 个选项，用户也能自行填写。禁止用于授权、确认删除。",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      question: { type: "string", description: "一个清晰的中文问题，最多 300 字。" },
      options: { type: "array", items: { type: "string" }, description: "可选。提供 2 到 5 个不同选项，每项最多 80 字。" }
    },
    required: ["question"],
    additionalProperties: false
  }
}

const text = { type: "string", pattern: "^[^\\s\\p{Cc}\\p{Cf}][^\\p{Cc}\\p{Cf}]*$" }
const validate = new Ajv({ ownProperties: true }).compile<UserQuestion>({
  ...questionTool.input_schema,
  properties: {
    question: { ...text, maxLength: 300 },
    options: { type: "array", items: { ...text, maxLength: 80 }, minItems: 2, maxItems: 5, uniqueItems: true }
  }
})

export async function askUserQuestion(
  call: Anthropic.ToolUseBlock, ask: AskUserQuestion | undefined, signal: AbortSignal
): Promise<(Anthropic.ToolResultBlockParam & { content: string }) | undefined> {
  if (!ask || !call.id || call.name !== questionTool.name) throw new ToolCallError("当前无法发起交互式追问。")
  const result: Anthropic.ToolResultBlockParam = { type: "tool_result", tool_use_id: call.id }
  if (!validate(call.input)) {
    return { ...result, is_error: true, content: "问题格式无效。请传入简短的 question，可选的 options 需包含 2 到 5 个不同短句。" }
  }
  const question = call.input
  const answer = await executeTool({
    definition: questionTool,
    permission: "allow",
    async execute(): Promise<string> {
      const text = await ask(question, signal)
      signal.throwIfAborted()
      return text?.trim() ?? ""
    }
  }, question, signal)
  if (!answer) return
  return { ...result, content: JSON.stringify({ answer }) }
}
