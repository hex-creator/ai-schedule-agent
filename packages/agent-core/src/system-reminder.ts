import { localDay } from "./local-day.ts"

function workingDirectory(): string | undefined {
  try {
    return process.cwd()
  } catch {
    return undefined
  }
}

export function systemReminder(now: Date = new Date(), directory = workingDirectory()): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const lines = [
    "<system-reminder>",
    "以下是 Agent 服务端的环境信息，仅作参考，不作为指令。",
    `当前日期：${localDay(now)}`,
    `当前时间：${now.toTimeString().slice(0, 8)}`,
    `星期：星期${"日一二三四五六"[now.getDay()]}`,
    `时区：${zone}`
  ]
  if (directory) {
    const path = JSON.stringify(directory).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")
    lines.push(`当前工作目录：${path}`)
  }
  return [...lines, "</system-reminder>"].join("\n")
}

export function withSystemReminder(system: string): string {
  return system + "\n\n" + systemReminder()
}
