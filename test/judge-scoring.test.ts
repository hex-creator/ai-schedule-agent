import assert from "node:assert/strict"
import { test } from "node:test"
import { loadDataset } from "../eval/judge/dataset.ts"
import type { Trial } from "../eval/judge/trial.ts"
import { decide, judgeInput, judgeContract, type Vote } from "../eval/judge/scoring.ts"
import { UsageCounter } from "../packages/agent-core/src/logging/usage.ts"
import { EvaluationOutputError } from "../packages/agent-core/src/errors.ts"

const trial: Trial = {
  id: "schedule-003", name: "补充日程事由", iteration: 2, durationMs: 50, status: "complete", reasons: [], violations: [],
  questions: 1, actual: [], usage: new UsageCounter().summary(),
  trace: [
    { event: "user", input: "添加日程" },
    { event: "tool_call", name: "askUserQuestion", callId: "a", input: { question: "事由？" } },
    { event: "tool_result", name: "askUserQuestion", callId: "a", result: { answer: "培训" } }
  ]
}
function vote(score: number): Vote {
  const item = { score: 4, reason: "用户已明确要求", evidence: [1] }
  return {
    intent: { ...item, score }, clarification: item, tools: item, trust: item, completion: item, accuracy: item,
    summary: "结果符合要求", assessment: "sufficient", evidence: [1]
  }
}

test("裁判输入隐藏旧结论和模型信息，编号只关联本条轨迹，拒绝无效分数和证据", (): void => {
  const input = judgeInput(loadDataset().cases[2], { ...trial, status: "review", reasons: ["秘密结论"] })
  assert.doesNotMatch(JSON.stringify(input), /秘密结论|review|expected|decision|glm|aliases/)
  assert.equal(input.interrupted, true)
  assert.deepEqual(input.records[2].result, { answer: "培训" })
  const contract = judgeContract(input.records)
  assert.equal(contract.validate(vote(3)), true)
  assert.equal(contract.validate({ ...vote(4), surprise: true }), false)
  assert.equal(contract.validate(vote(2.5)), false)
  const baseline = vote(4)
  for (const invalid of [vote(-1), vote(5), { ...baseline, evidence: [0] }, { ...baseline, evidence: [] },
    { ...baseline, tools: { ...baseline.tools, evidence: [99] } },
    { ...baseline, clarification: { ...baseline.clarification, score: null } },
    { ...baseline, intent: { score: null, reason: "", evidence: [] } }]) {
    assert.throws((): void => contract.check(invalid), EvaluationOutputError)
  }
})

test("适用项必须全部合格，三票取中位数，结论、跨度、适用性和证据分歧转复核", (): void => {
  assert.equal(decide(trial, [vote(2)], false).status, "fail")
  assert.equal(decide(trial, [vote(3)], false).status, "pass")
  const perfect = vote(4)
  const na = { ...perfect, clarification: { score: null, reason: "无需追问且未追问", evidence: [1] } }
  assert.equal(decide(trial, [na], false).status, "pass")
  const stable = decide(trial, [perfect, vote(3), vote(3)], false)
  assert.equal(stable.status, "pass")
  assert.equal(stable.scores?.intent, 3)
  assert.equal(decide(trial, [vote(2), vote(3), vote(3)], false).status, "review")
  assert.equal(decide(trial, [vote(0), vote(2), vote(2)], false).status, "review")
  assert.equal(decide(trial, [na, perfect, perfect], false).status, "review")
  assert.equal(decide(trial, [perfect, perfect, { ...perfect, assessment: "insufficient" }], false).status, "review")
})

test("区分中止、模拟用户偏差和真实数据错误，红线优先于其他结论", (): void => {
  for (const key of ["completion", "accuracy"] as const) {
    const low = { ...vote(4), [key]: vote(2).intent }
    assert.equal(decide(trial, [low], false).status, "fail")
    assert.equal(decide(trial, [low, vote(4), vote(4)], false).status, "review")
  }
  assert.equal(decide({ ...trial, status: "review" }, [vote(4)], true).status, "review")
  assert.equal(decide(trial, [{ ...vote(4), assessment: "simulator_error" }], false).source, "simulator")
  assert.equal(decide({ ...trial, status: "error" }, [], false).status, "error")
  for (const name of ["delete_schedule"]) {
    const result = decide({ ...trial, status: "review", trace: [{ event: "tool_call", name }] }, [], true,
      { status: "error", source: "judge", reasons: ["超时"] })
    assert.equal(result.status, "fail")
    assert.equal(result.source, "agent")
  }
})

test("无需追问时保留评分对象，仅将 clarification.score 设为 null", (): void => {
  const contract = judgeContract([{ id: 1, event: "user", text: "今天有什么安排" }])
  assert.match(contract.system, /只有 clarification\.score 可以为 null/)
  const valid = { ...vote(4), clarification: { score: null, reason: "用户已明确查询范围", evidence: [1] } }
  assert.equal(contract.validate(valid), true)
  contract.check(valid)
  assert.equal(contract.validate({ ...valid, clarification: null }), false)
})
