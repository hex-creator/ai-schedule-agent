import assert from "node:assert/strict"
import { test } from "node:test"
import { commandsFor } from "@schedule/protocol"

test("CLI 和网页共用命令定义，退出命令仅在 CLI 提供", (): void => {
  const cli = commandsFor("cli")
  const web = commandsFor("web")
  assert.deepEqual(cli.map((item): string => item.name), ["/help", "/compact", "/clear", "/exit"])
  assert.deepEqual(web.map((item): string => item.name), ["/help", "/compact", "/clear"])
  assert.deepEqual(web, cli.filter((item): boolean => item.action !== "exit"))
})
