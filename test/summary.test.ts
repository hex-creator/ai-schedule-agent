import assert from "node:assert/strict"
import { test } from "node:test"
import { SummaryValidationError } from "../packages/agent-core/src/errors.ts"
import { parseSummary, summaryMessages, type Summary } from "../packages/agent-core/src/summary.ts"

const summary = {
  goals: [], facts: [{ turn: 1, text: "周一 16:00" }], corrections: [], completed: [], pending: []
}

test("摘要需要完整分类和有效来源，保留旧来源并允许引用新增轮次", (): void => {
  const previous = { through: 2, summary }
  const next = { ...summary, corrections: [{ turn: 3, text: "更正为周二" }] }
  assert.deepEqual(parseSummary(JSON.stringify(next), 3, previous), next)
  assert.equal(summaryMessages(previous)[1].content, JSON.stringify(summary))
  for (const invalid of [
    {}, { ...summary, extra: true }, { ...summary, facts: [] },
    { ...summary, facts: [{ turn: 1, text: " " }] },
    ...[0, 2, 4].map((turn): Summary => ({ ...summary, facts: [{ turn, text: "无来源" }] }))
  ]) {
    assert.throws((): Summary => parseSummary(JSON.stringify(invalid), 3, previous), SummaryValidationError)
  }
  assert.throws((): Summary => parseSummary("非 JSON", 1), SummaryValidationError)
})
