import { stripVTControlCharacters } from "node:util"
import stringWidth from "string-width"

const graphemes = new Intl.Segmenter()

export function shorten(text: string, width: number): string {
  if (stringWidth(text) <= width) return text
  if (width <= 3) return ".".repeat(Math.max(0, width))
  let prefix = ""
  let used = 0
  for (const { segment } of graphemes.segment(text)) {
    used += stringWidth(segment)
    if (used > width - 3) break
    prefix += segment
  }
  return prefix + "..."
}

export function singleLine(text: string): string {
  return stripVTControlCharacters(text).replace(/[\p{Cc}\s]+/gu, " ").trim()
}

export function formatToolStatus(name: string, input: unknown, result: string, columns: number): string {
  const label = `● ${name} `
  const separator = " → "
  const params = singleLine(JSON.stringify(input) ?? "缺少参数")
  const output = singleLine(result)
  const available = columns - stringWidth(label + separator)
  if (available < 8) return shorten(label + params + separator + output, columns)
  const reserved = Math.min(stringWidth(output), Math.ceil(available / 2))
  const args = shorten(params, available - reserved)
  return label + args + separator + shorten(output, available - stringWidth(args))
}
