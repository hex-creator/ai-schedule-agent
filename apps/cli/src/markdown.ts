import { marked, type Token, type MarkedToken } from "marked"
import stringWidth from "string-width"
import { characters, clean } from "./editor.ts"
import type { Message } from "./store.ts"
import { shorten, singleLine } from "./tool-status.ts"

export type Span = { text: string, bold?: boolean, accent?: boolean, code?: boolean, italic?: boolean }
export type Line = { spans: Span[], kind: Message["kind"], first: boolean }

function inline(tokens: Token[], style: Omit<Span, "text"> = {}): Span[] {
  return tokens.flatMap((token): Span[] => {
    if (token.type === "br") return [{ ...style, text: "\n" }]
    if ("tokens" in token && token.tokens) return inline(token.tokens, {
      ...style, bold: style.bold || token.type === "strong", italic: style.italic || token.type === "em"
    })
    return [{ ...style, text: "text" in token && typeof token.text === "string" ? token.text : token.raw, code: token.type === "codespan" }]
  })
}

export function wrap(spans: Span[], width: number): Span[][] {
  const lines: Span[][] = [[]]
  let used = 0
  for (const span of spans) {
    let text = ""
    for (const part of characters(span.text)) {
      const size = stringWidth(part)
      if (part === "\n" || used + size > width) {
        if (text) lines[lines.length - 1].push({ ...span, text })
        lines.push([])
        text = ""
        used = 0
      }
      if (part !== "\n") {
        text += part
        used += size
      }
    }
    if (text) lines[lines.length - 1].push({ ...span, text })
  }
  return lines
}

function supported(token: Token): token is MarkedToken {
  return ["space", "heading", "paragraph", "code", "list", "table"].includes(token.type)
}

function blocks(tokens: Token[], width: number, indent = ""): Span[][] {
  const out: Span[][] = []
  for (const token of tokens) {
    if (!supported(token)) {
      out.push(inline([token]))
      continue
    }
    switch (token.type) {
      case "space": if (token.raw.length > 1) out.push([]); break
      case "heading": out.push(inline(token.tokens, { bold: true, accent: true })); break
      case "paragraph": out.push(inline(token.tokens)); break
      case "code":
        for (const line of token.text.split("\n")) out.push([{ text: "│ " + line, code: true }])
        break
      case "list":
        for (const [i, item] of token.items.entries()) {
          const rows = blocks(item.tokens, width, indent + "  ")
          const mark = token.ordered ? String(Number(token.start) + i) + ". " : "• "
          rows[0]?.unshift({ text: indent + mark, accent: true })
          out.push(...rows)
        }
        break
      case "table": {
        const grid = [token.header, ...token.rows].map((row): string[] =>
          row.map((cell): string => inline(cell.tokens).map((part): string => part.text).join("")))
        const sizes = grid[0].map((_, col): number => Math.max(...grid.map((row): number => stringWidth(row[col]))))
        if (sizes.reduce((sum, n): number => sum + n + 3, -3) <= width) {
          for (const [i, row] of grid.entries()) {
            const text = row.map((cell, col): string => cell + " ".repeat(sizes[col] - stringWidth(cell))).join(" │ ")
            out.push([{ text, bold: !i, accent: !i }])
            if (!i) out.push([{ text: sizes.map((n): string => "─".repeat(n)).join("─┼─"), accent: true }])
          }
        } else {
          for (const row of grid.slice(1)) {
            for (const [col, cell] of row.entries()) out.push([{ text: grid[0][col] + "  ", bold: true }, { text: cell }])
            out.push([])
          }
        }
        break
      }
      default: out.push(inline([token]))
    }
  }
  return out
}

const cache = new WeakMap<Message, { width: number, lines: Line[] }>()

export function messageLines(message: Message, width: number): Line[] {
  const cached = cache.get(message)
  if (cached?.width === width) return cached.lines
  const { kind } = message
  const text = clean(message.text)
  const rows = kind === "assistant" ? blocks(marked.lexer(text), width)
    : [[{ text: kind === "tool" ? shorten(singleLine(text), width) : text }]]
  const lines = rows.flatMap((row): Span[][] => wrap(row, width))
    .map((spans, index): Line => ({ spans, kind, first: index === 0 }))
  if (kind === "user" || kind === "assistant") lines.push({ kind: "info", first: false, spans: [] })
  cache.set(message, { width, lines })
  return lines
}
