import assert from "node:assert/strict"
import { test } from "node:test"
import stringWidth from "string-width"
import { formatToolStatus } from "../apps/cli/src/tool-status.ts"

test("状态行显示参数和单行结果", (): void => {
  const line = formatToolStatus("query_schedules", { id: 2 }, "第 2 条\r\n项目会议", 80)
  assert.equal(line, '● query_schedules {"id":2} → 第 2 条 项目会议')
})

test("长参数和中文结果共用终端列宽", (): void => {
  const line = formatToolStatus("query_schedules", { region: "城东".repeat(30) }, "项目会议".repeat(30), 64)
  assert.match(line, /\.\.\. → 项目会议.*\.\.\.$/)
  assert.ok(stringWidth(line) <= 64)
})
