import assert from "node:assert/strict"
import { test } from "node:test"
import { loadDataset, parseDataset } from "../eval/judge/dataset.ts"
import { EvaluationDatasetError } from "../packages/agent-core/src/errors.ts"

test("裁判数据集只接受四个必填字段和可选的初始日程和授权配置", (): void => {
  const { cases } = loadDataset()
  assert.equal(cases.length, 28)
  assert.deepEqual(cases.filter((item): boolean => Boolean(item.seed)).map((item): string => item.id), ["schedule-010", "schedule-012", "schedule-014", "schedule-015", "schedule-026", "schedule-027", "schedule-028"])
  const item = cases[0]
  const first = JSON.stringify(item)
  assert.deepEqual(parseDataset(first), [item])
  for (const source of ["", "{", first + "\n" + first, JSON.stringify({ ...item, userProfile: "   " }),
    JSON.stringify({ ...item, userProfile: undefined }), JSON.stringify({ ...item, answers: {} }),
    JSON.stringify({ ...item, expected: null }), JSON.stringify({ ...item, conflictApproval: { tool: "delete_schedule", approved: true } }), JSON.stringify({ ...item, seed: { ...cases[9].seed, date: "2026-02-30" } })]) {
    assert.throws((): void => { parseDataset(source) }, EvaluationDatasetError)
  }
})
