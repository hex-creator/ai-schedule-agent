import { createInterface } from "node:readline"
import type { AgentEvent, Dispatcher } from "@schedule/protocol"
import { cleared, commandAction, help, notice, unknown } from "./commands.ts"
import { createPlanStatus } from "./plan-status.ts"
import { formatToolStatus } from "./tool-status.ts"

export async function pipe(session: Dispatcher, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const { stdin, stdout } = process
  const reader = createInterface({ input: stdin, terminal: false })
  const close = (): void => reader.close()
  signal?.addEventListener("abort", close, { once: true })
  console.log("日程助手已启动。输入 /help 查看命令。")
  try {
    for await (const line of reader) {
      const content = line.trim()
      if (!content) continue
      const action = commandAction(content)
      const compact = action === "compact"
      if (content.startsWith("/") && !compact) {
        await session.dispatch({ type: action === "clear" ? "clear" : "dismiss" })
        if (action === "exit") break
        console.log(action === "help" ? help : action === "clear" ? cleared : unknown)
        continue
      }
      let failed = false
      let writing = false
      const plan = createPlanStatus({ columns: (): number => stdout.columns || 80, append: console.log })
      function render(event: AgentEvent): void {
        if (event.type === "answer.delta") {
          if (!writing) stdout.write("助手 > ")
          stdout.write(event.text)
          writing = true
        } else if (event.type === "output.ended" && writing) {
          stdout.write("\n")
          writing = false
        } else if (event.type === "answer.local") console.log("助手 > " + event.text)
        else if (event.type === "plan.progress") plan.progress(event.progress)
        else if (event.type === "tool.result" && !["plan_and_execute", "askUserQuestion"].includes(event.name)) {
          console.log(formatToolStatus(event.name, event.input, event.result, stdout.columns || 80))
        } else {
          const message = notice(event, compact)
          if (!message) return
          failed = event.type === "turn.failed" || event.type === "turn.cancelled"
          if (event.type === "turn.failed" || event.type === "plan.rejected") console.error(message)
          else console.log(message)
        }
      }
      try {
        await session.dispatch(compact ? { type: "compact" } : { type: "chat", content }, render)
      } catch (cause) {
        if (!failed) throw cause
      }
    }
  } finally {
    signal?.removeEventListener("abort", close)
    reader.close()
  }
}
