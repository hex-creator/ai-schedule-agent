import assert from "node:assert/strict"
import { test } from "node:test"
import { ToolPermissionError } from "../packages/agent-core/src/errors.ts"
import { executeTool, type Approval, type ToolRegistration } from "../packages/agent-core/src/tools/executor.ts"

const definition = { name: "example", input_schema: { type: "object" as const } }
const signal = new AbortController().signal

test("统一执行层使用本地策略，禁止模型通过参数修改授权结果", async (): Promise<void> => {
  let executions = 0
  const execute = (): string => String(++executions)
  const spoof = { permission: "allow", confirmed: true }
  await assert.rejects(executeTool({ definition, permission: "deny" }, spoof, signal), ToolPermissionError)
  const ask: ToolRegistration = {
    definition,
    permission: "ask",
    prepare: (): Approval => ({
      label: "确认删除", preview: "请确认", cancelMessage: "取消", execute, dispose(): void {}
    })
  }
  assert.match(await executeTool(ask, spoof, signal), /未执行/)
  assert.equal(await executeTool(ask, spoof, signal, async (): Promise<boolean> => false), "取消")
  assert.equal(executions, 0)
  assert.equal(await executeTool(ask, {}, signal, async (): Promise<boolean> => true), "1")
  assert.equal(await executeTool({ definition, permission: "allow", execute }, {}, signal), "2")
})
