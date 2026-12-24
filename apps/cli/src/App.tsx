import { useEffect, useMemo, type ReactElement } from "react"
import { Box, Text, render, useInput, usePaste, useWindowSize } from "ink"
import { useStore } from "zustand"
import type { AgentClient } from "@schedule/client-sdk"
import { clean, layout } from "./editor.ts"
import { handle } from "./keyboard.ts"
import { messageLines, wrap, type Line } from "./markdown.ts"
import { Chat, suggestions, type State } from "./store.ts"
import { approvalRows, ApprovalPanel, ChatInput, CommandMenu, MessageList, QuestionPanel, StatusBar, Welcome } from "./panels.tsx"

function preview(state: State, width: number): { lines: string[], options: number[] } {
  const { prompt } = state
  const lines: string[] = []
  const options: number[] = []
  function add(text: string): void {
    for (const row of wrap([{ text: clean(text) }], width)) {
      lines.push(row.map((part): string => part.text).join(""))
    }
  }
  if (prompt?.type === "approval.requested") add(prompt.preview)
  if (prompt?.type === "question.requested") {
    add(prompt.question.question)
    for (const [i, option] of (prompt.question.options ?? []).entries()) {
      options.push(lines.length)
      const marker = i === state.choice && !state.answer.text ? "❯ " : "  "
      add(marker + (i + 1) + ". " + option)
    }
  }
  return { lines, options }
}

export function App({ chat }: { chat: Chat }): ReactElement {
  const size = useWindowSize()
  return <Screen chat={chat} rows={size.rows} columns={size.columns} />
}

export function Screen({ chat, rows, columns }: { chat: Chat, rows: number, columns: number }): ReactElement {
  const state = useStore(chat.store)
  const width = Math.max(2, columns - 4)
  const { prompt, messages } = state
  const approval = prompt?.type === "approval.requested"
  const blocked = rows < 6 || columns < 14 || Boolean(prompt && (rows < 9 || columns < 32))
  const input = layout(prompt ? state.answer : state.draft, width)
  const count = approval ? approvalRows : Math.min(input.lines.length, 6, Math.max(1, rows - (prompt ? 8 : 5)))
  const offset = Math.min(Math.max(0, input.row - count + 1), input.lines.length - count)
  const menu = suggestions(state)
  const { lines: detail, options } = preview(state, width)
  const slots = Math.max(1, rows - count - 4)
  const size = Math.min(slots, detail.length || menu.length)
  const previewMax = Math.max(0, detail.length - size)
  const first = Math.min(state.preview, previewMax)
  const visible = detail.slice(first, first + size)
  const menuStart = Math.max(0, state.menu - size + 1)
  const page = Math.max(1, rows - count - 3 - size)
  const lines = useMemo((): Line[] => messages.flatMap((message): Line[] => messageLines(message, width)), [messages, width])
  const bottom = Math.max(0, lines.length - page)
  const top = Math.min(state.top ?? bottom, bottom)
  const view = { width, bottom, page: prompt ? size : page, previewMax, blocked, options }
  useInput((input, key): void => handle(chat, input, key, view))
  usePaste((text): void => handle(chat, text, {}, view, true))
  const playing = state.queue.length > 0
  useEffect((): (() => void) | undefined => {
    if (!playing) return
    const timer = setInterval((): void => chat.play(), 18)
    return (): void => clearInterval(timer)
  }, [chat, playing])
  useEffect((): void => {
    if (blocked && approval) chat.store.setState({ choice: 0 })
  }, [chat, blocked, approval])
  if (blocked) return <Text>请放大终端 · Esc 取消 · Ctrl+C 中止</Text>
  const rule = <Text dimColor>{"─".repeat(columns - 2)}</Text>
  return <Box height={rows} paddingX={1} flexDirection="column">
    <Box height={page} flexShrink={0} flexDirection="column" overflow="hidden">
      {messages.length ? <MessageList lines={lines.slice(top, top + page)} /> : <Welcome model={chat.model} width={width} height={page} />}
    </Box>
    {rule}
    {menu.length > 0 && <CommandMenu selected={state.menu - menuStart} lines={menu.slice(menuStart, menuStart + size)
      .map((item): string => item.name.padEnd(12) + item.description)} />}
    {approval ? <ApprovalPanel lines={visible} choice={state.choice} label={prompt.label} position={previewMax ? `${first + 1}–${first + size}/${detail.length}` : ""} /> : <>
      {prompt && <QuestionPanel lines={visible} />}
      <ChatInput rows={rows} input={input} offset={offset} count={count} placeholder={prompt ? "输入回答" : state.running ? "可提前输入下一条消息" : "输入消息，或按 / 查看命令"} />
    </>}
    {rule}
    <StatusBar state={state} width={columns - 2} />
  </Box>
}

export async function runApp(session: AgentClient): Promise<void> {
  session.signal.throwIfAborted()
  const chat = new Chat(session, (): void => instance.unmount(), session.model)
  const instance = render(<App chat={chat} />, { alternateScreen: true, interactive: true, exitOnCtrlC: false, maxFps: 60 })
  const close = (): void => instance.unmount()
  session.signal.addEventListener("abort", close, { once: true })
  process.stdin.once("end", close)
  process.stdin.once("close", close)
  try {
    await instance.waitUntilExit()
  } finally {
    session.signal.removeEventListener("abort", close)
    process.stdin.off("end", close)
    process.stdin.off("close", close)
  }
}
