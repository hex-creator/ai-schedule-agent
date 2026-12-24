import { randomUUID } from "node:crypto"
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { pino } from "pino"
import { redact } from "./redact.ts"

const directory = fileURLToPath(new URL("../../../../logs", import.meta.url))
const retentionMs = 7 * 24 * 60 * 60 * 1000
const fileLimit = 20 * 1024 * 1024

export type LogWriter = (level: "info" | "warn" | "error", fields: Record<string, unknown>, body?: unknown) => void

function removeExpired(folder: string, now: number): void {
  for (const name of readdirSync(folder)) {
    if (!/^agent-\d{4}-\d{2}-\d{2}-[a-f0-9-]{36}\.log$/.test(name)) continue
    const path = join(folder, name)
    const file = lstatSync(path)
    if (file.isFile() && file.mtimeMs < now - retentionMs) unlinkSync(path)
  }
}

function fileDestination(folder: string, limit: number): pino.DestinationStream {
  const path = join(folder, "agent.log")
  let lastCleanup = ""
  return {
    write(line: string): void {
      const now = new Date()
      const today = now.toISOString().slice(0, 10)
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      const parent = lstatSync(folder)
      if (!parent.isDirectory()) return
      if ((parent.mode & 0o777) !== 0o700) chmodSync(folder, 0o700)
      const current = lstatSync(path, { throwIfNoEntry: false })
      if (current && (!current.isFile() || current.nlink !== 1)) return
      if (current && current.size > 0) {
        const day = current.mtime.toISOString().slice(0, 10)
        if (day !== today || current.size + Buffer.byteLength(line) > limit) {
          chmodSync(path, 0o600)
          renameSync(path, join(folder, `agent-${day}-${randomUUID()}.log`))
        }
      }
      if (lastCleanup !== today) {
        removeExpired(folder, now.getTime())
        lastCleanup = today
      }
      const fd = openSync(path, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
      try {
        if ((fstatSync(fd).mode & 0o777) !== 0o600) fchmodSync(fd, 0o600)
        writeFileSync(fd, line)
      } finally {
        closeSync(fd)
      }
    }
  }
}

export function createLogWriter(folder = directory, limit = fileLimit): LogWriter {
  const logger = pino({
    base: { pid: process.pid },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label): { level: string } => ({ level: label }) }
  }, fileDestination(folder, limit))
  return (level, fields, body): void => {
    try {
      const includeBody = process.env.NODE_ENV !== "production" && body !== undefined
      logger[level](includeBody ? { ...fields, body: redact(body) } : fields)
    } catch {
      return
    }
  }
}
