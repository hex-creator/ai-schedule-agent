import assert from "node:assert/strict"
import { mkdtempDisposableSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createLogWriter } from "../packages/agent-core/src/logging/logger.ts"
import { redact } from "../packages/agent-core/src/logging/redact.ts"

test("保留长上下文，遮盖认证字段和自由文本中的凭证", (): void => {
  const text = "a".repeat(100_000)
  const data = redact({
    text, auth: "sensitive", private_key: "hidden",
    message: "API Key: abcdef\nCookie: id=private; token=123\n通知请发到 demo@company.cn"
  })
  assert.deepEqual(data, {
    text, auth: "[已脱敏]", private_key: "[已脱敏]",
    message: "API Key: [已脱敏]\nCookie:[已脱敏]\n通知请发到 [已脱敏]"
  })
})

test("开发日志递归脱敏，包括工具结果内嵌的 JSON，保留日程和时间", (t): void => {
  using folder = mkdtempDisposableSync(join(tmpdir(), "agent-"))
  t.mock.property(process, "env", { NODE_ENV: "development", ANTHROPIC_API_KEY: "auth-test-key" })
  const log = createLogWriter(folder.path)
  const body = {
    system: "引用日程", headers: { accept: "application/json" },
    messages: [{ content: '日程 16:00\n手机号 13800138000 邮箱 a@example.org 密码为abc123' },
      { content: JSON.stringify([{ token: "nested-secret", id: 3, result: "4111 1111 1111 1111" }]) }],
    input: { authorization: "private", api_key: "credential", password: "password123" },
    text: "证件 11010119900307555X，Bearer abc.def 以及 auth-test-key"
  }
  const before = JSON.stringify(body)
  log("info", { event: "api.request" }, body)
  const path = join(folder.path, "agent.log")
  const text = readFileSync(path, "utf8")
  assert.equal(text.trim().split("\n").length, 1)
  assert.doesNotMatch(text, /application\/json|headers|138001|example.org|abc123|nested-secret|4111|credential|private|password123|110101|abc.def|auth-test-key/)
  assert.match(text, /引用日程/)
  assert.match(text, /16:00/)
  assert.match(text, /id.*3/)
  assert.match(text, /"level":"info"/)
  assert.equal(JSON.stringify(body), before)
  assert.equal(statSync(folder.path).mode & 0o777, 0o700)
  assert.equal(statSync(path).mode & 0o777, 0o600)
})

test("生产日志只输出元数据，写入失败不输出警告或抛出异常", (t): void => {
  using folder = mkdtempDisposableSync(join(tmpdir(), "agent-"))
  t.mock.property(process, "env", { NODE_ENV: "production" })
  const log = createLogWriter(folder.path)
  log("warn", { event: "api.error" }, { messages: ["原文"] })
  const path = join(folder.path, "agent.log")
  const text = readFileSync(path, "utf8")
  assert.match(text, /api.error/)
  assert.doesNotMatch(text, /body|messages|原文/)
  const warn = t.mock.method(console, "warn", (): void => {})
  const error = t.mock.method(console, "error", (): void => {})
  createLogWriter(path)("error", { event: "api.error" })
  assert.equal(warn.mock.callCount() + error.mock.callCount(), 0)
  assert.equal(readFileSync(path, "utf8"), text)
})

test("按文件大小和日期轮转，清理满七天的归档，保留无关文件", (): void => {
  using folder = mkdtempDisposableSync(join(tmpdir(), "agent-"))
  const path = join(folder.path, "agent.log")
  const log = createLogWriter(folder.path, 130)
  log("info", { event: "first" })
  log("info", { event: "second" })
  assert.equal(readdirSync(folder.path).length, 2)
  assert.doesNotMatch(readFileSync(path, "utf8"), /first/)
  const yesterday = new Date(Date.now() - 86400000)
  utimesSync(path, yesterday, yesterday)
  createLogWriter(folder.path)("info", { event: "third" })
  assert.equal(readdirSync(folder.path).length, 3)
  assert.doesNotMatch(readFileSync(path, "utf8"), /second/)
  const other = join(folder.path, "agent-unrelated.log")
  writeFileSync(other, "保留")
  for (const name of readdirSync(folder.path)) utimesSync(join(folder.path, name), 1, 1)
  createLogWriter(folder.path)("info", { event: "fourth" })
  assert.deepEqual(readdirSync(folder.path).sort(), ["agent-unrelated.log", "agent.log"])
})
