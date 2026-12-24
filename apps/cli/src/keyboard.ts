import type { Key } from "ink"
import { characters, editor, empty, insert, vertical, type Editor } from "./editor.ts"
import { suggestions, type Chat } from "./store.ts"

export type View = { width: number, page: number, bottom: number, previewMax: number, blocked: boolean, options?: number[] }

export function handle(chat: Chat, input: string, key: Partial<Key>, view: View, paste = false): void {
  const { getState, setState } = chat.store
  const s = getState()
  const p = s.prompt
  if (key.eventType === "release") return
  if (!paste && key.ctrl && input === "c") return chat.interrupt()
  const direction = key.upArrow ? -1 : key.downArrow ? 1 : 0
  if (p && key.escape) {
    void chat.respond(true).catch((): void => chat.interrupt())
    return
  }
  if (key.pageUp || key.pageDown || (key.ctrl && key.end)) {
    const step = key.pageUp ? -view.page : view.page
    if (p) return setState({ preview: Math.max(0, Math.min(view.previewMax, key.end ? view.previewMax : s.preview + step)) })
    const top = key.end ? view.bottom : Math.max(0, (s.top ?? view.bottom) + step)
    if (top >= view.bottom) return setState({ top: undefined, unread: false })
    return setState({ top })
  }
  if (p?.type === "approval.requested") {
    if (view.blocked || paste) return setState({ choice: 0 })
    if (direction) return setState({ choice: 1 - s.choice })
    if (key.return && key.eventType !== "repeat") void chat.respond(false).catch((): void => chat.interrupt())
    else setState({ choice: 0 })
    return
  }
  const value = p ? s.answer : s.draft
  const update = (next: Editor): void => {
    if (p) setState({ answer: next })
    else setState({ draft: next, menu: 0, index: -1 })
  }
  if (paste) return update(insert(value, input))
  const menu = suggestions(s)
  if (key.escape) return setState({ menu: -1 })
  if (menu.length && direction) return setState({ menu: (s.menu + direction + menu.length) % menu.length })
  if (key.tab) {
    if (menu[s.menu]) update(editor(menu[s.menu].name))
    return
  }
  const newline = input === "\n" || (key.ctrl && input === "j")
  if (newline || key.return && value.text.endsWith("\\") && value.cursor === characters(value.text).length) {
    return update(insert(value, "\n", newline ? 0 : -1))
  }
  if (key.return) {
    if (p) {
      if (!view.blocked && (value.text.trim() || p.question.options?.length)) {
        void chat.respond(false).catch((): void => chat.interrupt())
      }
    } else void chat.send(menu[s.menu]?.name ?? value.text.trim())
    return
  }
  if (direction) {
    const count = p?.question.options?.length ?? 0
    if (count && !value.text) {
      const choice = (s.choice + direction + count) % count
      const row = view.options?.[choice] ?? 0
      const preview = Math.min(view.previewMax, Math.max(row - view.page + 1, Math.min(row, s.preview)))
      return setState({ choice, preview })
    }
    const next = vertical(value, view.width, direction)
    if (next) {
      if (p) setState({ answer: next })
      else setState({ draft: next })
    } else if (!p) {
      const index = Math.max(-1, Math.min(s.history.length - 1, s.index - direction))
      const saved = s.index < 0 ? value : s.saved
      setState({ index, saved, draft: index < 0 ? saved : editor(s.history[index]), menu: -1 })
    }
    return
  }
  if (key.backspace || key.delete) return update(insert(value, "", key.backspace ? -1 : 1))
  if (key.leftArrow || key.rightArrow || key.home || key.end) {
    const size = characters(value.text).length
    const cursor = key.home ? 0 : key.end ? size : value.cursor + (key.leftArrow ? -1 : 1)
    return update({ ...value, cursor: Math.max(0, Math.min(cursor, size)) })
  }
  if (key.ctrl && input === "u") return update(empty)
  if (input && !key.ctrl && !key.meta) update(insert(value, input))
}
