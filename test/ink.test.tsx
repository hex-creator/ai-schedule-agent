import assert from "node:assert/strict"
import { test } from "node:test"
import { stripVTControlCharacters } from "node:util"
import { PassThrough } from "node:stream"
import { render, renderToString } from "ink"
import type { AgentCommand, EventData } from "@schedule/protocol"
import { Chat } from "../apps/cli/src/store.ts"
import { Screen } from "../apps/cli/src/App.tsx"
import { ChatInput } from "../apps/cli/src/panels.tsx"
import { editor, layout } from "../apps/cli/src/editor.ts"
import { handle, type View } from "../apps/cli/src/keyboard.ts"
import { messageLines } from "../apps/cli/src/markdown.ts"

const view: View = { width: 48, page: 8, bottom: 20, previewMax: 2, blocked: false }
const approval = { type: "approval.requested", requestId: "a", preview: "日程 会议室", label: "确认删除" } as const
const question = { type: "question.requested", requestId: "q", question: { question: "哪一天？", options: ["周一", "周二"] } } satisfies EventData

function setup(): { chat: Chat, commands: AgentCommand[], emit(data: EventData): void } {
  const commands: AgentCommand[] = []
  const chat = new Chat({ async dispatch(command): Promise<void> { commands.push(command) } }, (): void => {})
  return { chat, commands, emit(data): void { chat.receive({ ...data, turnId: "t", sessionId: "s", sequence: 1 }) } }
}

function screen(chat: Chat, rows = 18, columns = 58): string {
  return stripVTControlCharacters(renderToString(<Screen chat={chat} columns={columns} rows={rows} />, { columns }))
}

test("全屏输入区随窗口调整，状态栏保留上下文，长草稿只显示六行", (): void => {
  const { chat, emit } = setup()
  emit({ type: "context.usage", fraction: 0.5 })
  assert.match(screen(chat), /日程助手/)
  handle(chat, "最早\r\n二\n三\n四\n五\n六\n最后", {}, view, true)
  const lines = screen(chat).split("\n")
  assert.equal(lines.length, 18)
  assert.match(lines.at(-1) ?? "", /上下文 50%$/)
  assert.match(lines.at(-3) ?? "", /最后/)
  assert.doesNotMatch(lines.join(""), /最早/)
  assert.match(screen(chat, 7, 22), /最后/)
})

test("中文、组合字符、粘贴、换行、历史、命令列表和补全", (): void => {
  const { chat } = setup()
  const state = chat.store.getState
  handle(chat, "北京👩‍💻沪", {}, view, true)
  handle(chat, "", { leftArrow: true }, view)
  handle(chat, "", { backspace: true }, view)
  handle(chat, "j", { ctrl: true }, view)
  assert.equal(state().draft.text, "北京\n沪")
  handle(chat, "c", { ctrl: true }, view)
  chat.store.setState({ history: ["旧问题"] })
  handle(chat, "", { upArrow: true }, view)
  assert.equal(state().draft.text, "旧问题")
  handle(chat, "", { downArrow: true }, view)
  handle(chat, "/", {}, view)
  assert.match(screen(chat), /立即压缩/)
  handle(chat, "", { downArrow: true }, view)
  handle(chat, "", { tab: true }, view)
  assert.equal(state().draft.text, "/compact")
  handle(chat, "", { escape: true }, view)
  assert.doesNotMatch(screen(chat), /立即压缩/)
})

test("执行中可预输入，追问独立作答，支持编号、自由输入和取消", (): void => {
  const { chat, emit, commands } = setup()
  chat.store.setState({ running: true })
  handle(chat, "预输入", {}, view)
  handle(chat, "", { return: true }, view)
  assert.equal(commands.length, 0)
  for (const text of ["2", "周三", ""]) {
    emit(question)
    assert.match(screen(chat), /哪一天/)
    handle(chat, text, {}, view)
    handle(chat, "", text ? { return: true } : { escape: true }, view)
    assert.equal(chat.store.getState().draft.text, "预输入")
  }
  assert.deepEqual(chat.store.getState().messages, [
    { kind: "assistant", text: "哪一天？" }, { kind: "user", text: "周二" },
    { kind: "assistant", text: "哪一天？" }, { kind: "user", text: "周三" },
    { kind: "assistant", text: "哪一天？" }, { kind: "info", text: "已跳过" }
  ])
  assert.deepEqual(commands.map((c): string | undefined => c.type === "answer" ? c.answer : undefined), ["周二", "周三", undefined])
})

test("删除默认取消，方向键选择，文字和粘贴不能授权，小窗口仅允许取消", (): void => {
  const { chat, emit, commands } = setup()
  for (const action of ["default", "accept", "text", "paste", "escape", "small"]) {
    emit(approval)
    assert.match(screen(chat), /日程 会议室\n +❯ 取消 *\n +确认删除/)
    if (action !== "default") handle(chat, "", { downArrow: true }, view)
    if (action === "text" || action === "paste") handle(chat, "确认删除", {}, view, action === "paste")
    if (action === "small") {
      assert.match(screen(chat, 8), /请放大/)
      handle(chat, "", { return: true }, { ...view, blocked: true })
      assert.ok(chat.store.getState().prompt)
    }
    handle(chat, "", ["escape", "small"].includes(action) ? { escape: true } : { return: true }, view)
  }
  assert.deepEqual(commands.map((c): boolean => c.type === "approve" && c.approved), [false, true, false, false, false, false])
})

test("上翻暂停跟随，Ctrl+End 回底部，播放积压加速，交互前显示全文", (): void => {
  const { chat, emit } = setup()
  const state = chat.store.getState
  handle(chat, "", { pageUp: true }, view)
  emit({ type: "answer.delta", text: "日程".repeat(200) })
  chat.play()
  assert.ok(state().messages[0].text.length > 1)
  assert.equal(state().top, 12)
  assert.equal(state().unread, true)
  handle(chat, "", { ctrl: true, end: true }, view)
  assert.equal(state().top, undefined)
  chat.interrupt()
  assert.equal(state().messages[0].text.length, 400)
  emit({ type: "answer.delta", text: "核对日期" })
  emit(question)
  assert.equal(state().messages.at(-1)?.text, "核对日期")
  assert.equal(state().queue.length, 0)
})

test("执行中中止保留已播放部分和草稿，隐藏剩余内容", async (): Promise<void> => {
  const chat = new Chat({
    async dispatch(_, listener, signal): Promise<void> {
      assert.ok(listener && signal)
      const id = { sessionId: "s", turnId: "t", sequence: 1 }
      await listener({ ...id, type: "answer.delta", text: "部分回答" })
      assert.ok(signal.aborted)
      await listener({ ...id, type: "turn.cancelled" })
    }
  }, (): void => {})
  const pending = chat.send("问题")
  chat.play()
  chat.store.setState({ draft: editor("下一条") })
  chat.interrupt()
  await pending
  const state = chat.store.getState()
  assert.equal(state.messages[1].text, "部")
  assert.match(screen(chat), /已中止本轮/)
  assert.equal(state.draft.text, "下一条")
  assert.equal(state.queue.length, 0)
})

test("Markdown 支持标题、列表、代码、粗体和表格，窄屏表格逐项显示", (): void => {
  const message = { kind: "assistant", text: "# 日程\n\n- **会议**\n- `开会`\n\n|项目|时间|\n|---|---|\n|讨论|15:30|" } as const
  const wide = messageLines(message, 40).flatMap((line): typeof line.spans => line.spans)
  assert.ok(wide.some((span): boolean => span.bold === true && span.text === "会议"))
  assert.ok(wide.some((span): boolean => span.code === true && span.text === "开会"))
  assert.ok(wide.some((span): boolean => span.text.includes("│")))
  const narrow = messageLines(message, 10).flatMap((line): string[] => line.spans.map((part): string => part.text)).join("")
  assert.match(narrow, /项目  讨论时间  15:30/)
})

test("窄屏选择时跟随选项，长预览翻页时保持授权按钮可见", (): void => {
  const { chat, emit } = setup()
  emit({ ...question, question: { question: "选择", options: ["一", "二", "三", "四", "五"] } })
  handle(chat, "", { upArrow: true }, { ...view, page: 4, options: [1, 2, 3, 4, 5] })
  assert.match(screen(chat, 9, 40), /❯ 5. 五/)
  emit({ ...approval, preview: "甲\n乙\n丙\n丁\n戊\n总额" })
  assert.match(screen(chat, 9, 40), /❯ 取消.*1–3\/6\n +确认删除/)
  handle(chat, "", { pageDown: true }, { ...view, page: 3, previewMax: 3 })
  assert.match(screen(chat, 9, 40), /总额[\s\S]*❯ 取消.*4–6\/6\n +确认删除/)
})

test("真实终端光标跟随中文、组合字素、软换行和滚动后的可见行", async (): Promise<void> => {
  for (const [text, cursor, width, offset, count, expected] of [
    ["北京A", 2, 20, 0, 1, 8],
    ["👩‍💻A中", 2, 20, 0, 1, 7],
    ["北京杭州", 3, 4, 0, 2, 6],
    ["甲\n乙\n丙", 3, 20, 1, 2, 6]
  ] as const) {
    const stdout = new PassThrough()
    let output = ""
    stdout.on("data", (chunk: Buffer): void => { output += chunk.toString() })
    const input = layout({ text, cursor }, width)
    const ui = render(<ChatInput input={input} rows={count + 2} offset={offset} count={count} placeholder="" />, {
      stdout, interactive: true, patchConsole: false
    })
    try {
      await ui.waitUntilRenderFlush()
      const up = count - input.row + offset
      assert.ok(output.includes(`\x1b[${up}A\x1b[${expected}G\x1b[?25h`), JSON.stringify(output))
    } finally {
      ui.unmount()
      await ui.waitUntilExit()
      stdout.destroy()
    }
  }
})
