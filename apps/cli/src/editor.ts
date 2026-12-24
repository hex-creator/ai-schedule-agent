import stringWidth from "string-width"
import { stripVTControlCharacters } from "node:util"

const segmenter = new Intl.Segmenter()

export function characters(text: string): string[] {
  return Array.from(segmenter.segment(text), (part): string => part.segment)
}

export function clean(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n?/g, "\n").replaceAll("\t", "  ").replace(/[^\P{Cc}\n]/gu, "")
}

export type Editor = { text: string, cursor: number }
export const empty: Editor = { text: "", cursor: 0 }

export function editor(text: string): Editor {
  return { text, cursor: characters(text).length }
}

export function insert(value: Editor, input: string, remove = 0): Editor {
  const parts = characters(value.text)
  const start = Math.max(0, value.cursor + Math.min(remove, 0))
  const before = parts.slice(0, start).join("") + clean(input)
  return { text: before + parts.slice(value.cursor + Math.max(0, remove)).join(""), cursor: characters(before).length }
}

type Line = { start: number, parts: string[] }

export function layout(value: Editor, width: number): { lines: Line[], row: number, column: number } {
  const lines: Line[] = [{ start: 0, parts: [] }]
  let row = 0
  let used = 0
  const parts = characters(value.text)
  for (let i = 0; i <= parts.length; i++) {
    const part = parts[i] ?? " "
    const size = stringWidth(part)
    if (used && used + size > width) {
      lines.push({ start: i, parts: [] })
      used = 0
    }
    if (i === value.cursor) row = lines.length - 1
    if (part === "\n") {
      lines.push({ start: i + 1, parts: [] })
      used = 0
    } else if (i < parts.length) {
      lines[lines.length - 1].parts.push(part)
      used += size
    }
  }
  return { lines, row, column: value.cursor - lines[row].start }
}

export function vertical(value: Editor, width: number, direction: number): Editor | undefined {
  const { lines, row, column } = layout(value, width)
  const target = lines[row + direction]
  if (!target) return
  const limit = stringWidth(lines[row].parts.slice(0, column).join(""))
  let cursor = target.start
  let used = 0
  for (const part of target.parts) {
    used += stringWidth(part)
    if (used > limit || cursor + 1 === lines[row + direction + 1]?.start) break
    cursor++
  }
  return { ...value, cursor }
}
