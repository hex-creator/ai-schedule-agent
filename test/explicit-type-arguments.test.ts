import assert from "node:assert/strict"
import { test } from "node:test"
import { ESLint } from "eslint"

test("自定义泛型函数及其别名和方法必须显式传入类型参数", async (): Promise<void> => {
  const eslint = new ESLint()
  const source = `
    import { withRetries, withRetries as retry } from "../packages/agent-core/src/scheduler.ts"
    const signal = new AbortController().signal
    const progress = (): void => {}
    const run = async (): Promise<string> => "完成"
    withRetries("查询", signal, progress, run)
    retry("查询", signal, progress, run)
    withRetries<string>("查询", signal, progress, run)
    const retryText = withRetries<string>
    retryText("查询", signal, progress, run)
    const tools = { echo<T>(value: T): T { return value } }
    tools.echo(1)
    tools.echo<number>(1)
    const values = [1]
    values.map((value): number => value)
  `
  const [report] = await eslint.lintText(source, { filePath: import.meta.filename })
  const lines = source.split("\n")
  const violations = report.messages.map((message): string => {
    assert.equal(message.ruleId, "project/explicit-type-arguments")
    assert.equal(message.severity, 2)
    return lines[message.line - 1].trim()
  })
  assert.deepEqual(violations, [
    'withRetries("查询", signal, progress, run)',
    'retry("查询", signal, progress, run)',
    "tools.echo(1)"
  ])
})
