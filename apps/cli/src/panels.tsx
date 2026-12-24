import { Box, Text, useAnimation, useCursor } from "ink"
import type { ReactElement } from "react"
import { layout } from "./editor.ts"
import type { Line } from "./markdown.ts"
import type { State } from "./store.ts"
import { formatContextUsage } from "./context-status.ts"
import { shorten, singleLine } from "./tool-status.ts"
import stringWidth from "string-width"

export const cyan = "NO_COLOR" in process.env ? undefined : "cyan"
const background = "NO_COLOR" in process.env ? undefined : "#18343b"

export function Welcome({ width, height, model }: { width: number, height: number, model: string }): ReactElement {
  return <Box flexDirection="column" paddingLeft={1} paddingTop={height > 8 ? 1 : 0}>
    <Text color={cyan} bold>{shorten("◆  日程助手", width)}</Text>
    {height > 3 && <Text dimColor>{shorten("   " + singleLine(model) + "  ·  " + process.cwd(), width)}</Text>}
    {height > 6 && <Box marginTop={1} flexDirection="column">
      <Text>{shorten("   添加、查询、修改和删除日程", width)}</Text>
      <Text dimColor>{shorten("   试试「明天下午和小李在公司开会」", width)}</Text>
    </Box>}
  </Box>
}

export function MessageList({ lines }: { lines: Line[] }): ReactElement {
  return <Box flexDirection="column">{lines.map(({ spans, first, kind }, i): ReactElement => {
    const user = kind === "user"
    const prefix = first && user ? "❯ " : first && kind === "assistant" ? "● " : "  "
    return <Box key={i} height={1} backgroundColor={user ? background : undefined}>
      <Text wrap="truncate" color={kind === "error" ? "red" : undefined} dimColor={kind === "info" || kind === "tool"}>
        <Text color={cyan} bold>{prefix}</Text>
        {spans.map((span, j): ReactElement => <Text key={j} bold={span.bold} italic={span.italic}
          color={span.accent || span.code ? cyan : undefined}>{span.text}</Text>)}
      </Text>
    </Box>
  })}</Box>
}

export function ChatInput({ input, offset, count, placeholder, rows }: {
  input: ReturnType<typeof layout>, offset: number, count: number, placeholder: string, rows: number
}): ReactElement {
  const { setCursorPosition } = useCursor()
  const before = input.lines[input.row].parts.slice(0, input.column).join("")
  setCursorPosition({
    x: 1 + stringWidth("❯ " + before),
    y: rows - 2 - count + input.row - offset
  })
  return <Box flexDirection="column">{input.lines.slice(offset, offset + count).map(({ parts }, i): ReactElement =>
    <Text key={i} wrap="truncate">
      <Text color={cyan} bold>{i + offset === 0 ? "❯ " : "  "}</Text>
      {parts.join("")}
      {!parts.length && input.lines.length === 1 && <Text dimColor> {placeholder}</Text>}
    </Text>
  )}</Box>
}

export function CommandMenu({ lines, selected }: { lines: string[], selected: number }): ReactElement {
  return <Box flexDirection="column">{lines.map((line, i): ReactElement =>
    <Text key={i} wrap="truncate" color={selected === i ? cyan : undefined} bold={selected === i}>
      {selected === i ? "❯ " : "  "}{line}
    </Text>)}</Box>
}

export function QuestionPanel({ lines }: { lines: string[] }): ReactElement {
  return <Box flexDirection="column">{lines.map((line, i): ReactElement =>
    <Text key={i} wrap="truncate" color={cyan}>  {line || " "}</Text>)}</Box>
}

export const approvalRows = 2

export function ApprovalPanel({ lines, choice, label, position }: { lines: string[], choice: number, label: string, position: string }): ReactElement {
  return <Box flexDirection="column">
    <QuestionPanel lines={lines} />
    <Box justifyContent="space-between">
      <Box flexDirection="column" flexGrow={1}>
        {["取消", label].map((option, index): ReactElement =>
          <Text key={index} wrap="truncate">  <Text inverse={choice === index}>{choice === index ? "❯ " : "  "}{option} </Text></Text>)}
      </Box>
      {position && <Text dimColor>{position}</Text>}
    </Box>
  </Box>
}

export function StatusBar({ state, width }: { state: State, width: number }): ReactElement {
  const { frame } = useAnimation({ isActive: Boolean(state.waiting), interval: 100 })
  const usage = (width < 38 ? "" : "上下文 ") + formatContextUsage(state.fraction)
  const prompt = state.prompt
  let hint = "/ 命令   Ctrl+J 换行   PgUp 历史"
  if (state.running) hint = "执行中 · 可预输入   Ctrl+C 中止"
  if (state.queue.length && !state.running) hint = "正在显示回答 · Ctrl+C 显示全文"
  if (state.waiting) hint = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[frame % 10] + " " + state.waiting + "   Ctrl+C 中止"
  if (state.top !== undefined) hint = (state.unread ? "↓ 有新内容" : "历史记录") + "   Ctrl+End 回到底部"
  if (prompt) hint = "↑↓ 选择 · Enter 确定 · Esc 取消 · PgUp/Dn 翻页"
  const left = shorten(hint, Math.max(0, width - stringWidth(usage) - 2))
  return <Box justifyContent="space-between">
    <Text dimColor={!state.waiting} color={state.waiting ? cyan : undefined}>{left}</Text>
    <Text color={state.fraction >= 0.85 ? "yellow" : cyan}>{usage}</Text>
  </Box>
}
