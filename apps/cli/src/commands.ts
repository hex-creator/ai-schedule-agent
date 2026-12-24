import { commandsFor, type AgentEvent, type SlashCommand } from "@schedule/protocol"
import { singleLine } from "./tool-status.ts"

export const commands = commandsFor("cli")

export function commandAction(content: string): SlashCommand["action"] | undefined {
  return commands.find((command): boolean => command.name === content)?.action
}

export const help = [
  ...commands.map((entry): string => entry.name.padEnd(12) + entry.description),
  "可说“查询本周日程”或“明天下午和小林在会议室评审方案”。",
  "删除前请核对日程，再确认删除。"
].join("\n")

export const cleared = "已清空对话。已保存的日程仍可查询。"
export const unknown = "未知命令。输入 /help 查看可用命令。"

export function notice(event: AgentEvent, compact: boolean): string | undefined {
  if (event.type === "turn.cancelled") return "已中止本轮。"
  if (event.type === "turn.failed") {
    const label = compact ? "压缩失败，已保留原上下文。" : "请求失败"
    return `${label} [${event.code}] ${singleLine(event.message)}`
  }
  if (event.type === "plan.rejected") return `第 ${event.attempt} 次计划校验失败，原始参数为 ${JSON.stringify(event.input)}`
  if (event.type !== "turn.completed" || event.action !== "compact") return
  const result = event.summary
  if (!result) return "没有需要压缩的新问答。"
  return `已压缩 ${result.compressedTurns} 轮问答。预计上下文用量 ${result.beforeTokens} → ${result.afterTokens} Token。`
}
