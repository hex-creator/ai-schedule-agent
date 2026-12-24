import assert from "node:assert/strict"
import { mkdtempDisposableSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import { EvaluationConfigError } from "../packages/agent-core/src/errors.ts"
import { UsageCounter } from "../packages/agent-core/src/logging/usage.ts"
import { loadDataset } from "../eval/schedule/dataset.ts"
import { batch, optionsFor, selectCases } from "../eval/schedule/index.ts"
import { buildReport, compare, loadBaseline, reportLines, saveReport, summarize, trialLine } from "../eval/schedule/report.ts"
import type { Trial, Status } from "../eval/schedule/trial.ts"

const { cases, version } = loadDataset()
const metadata = { model: "test", datasetVersion: version, commit: "example", dirty: false, repeat: 1, concurrency: 1 }

function sample(id: string, status: Status, iteration = 1): Trial {
  return {
    id, status, name: "模拟", iteration, violations: [], reasons: [], expected: null, actual: [],
    differences: [], questions: 0, durationMs: 10, trace: [], usage: new UsageCounter().summary()
  }
}

test("命令行默认 39 次串行，可指定案例、重复和并发，错误配置不启动模型", async (): Promise<void> => {
  const defaults = optionsFor([])
  const signal = new AbortController().signal
  let active = 0
  let peak = 0
  async function mockRun(scenario: typeof cases[number], iteration: number): Promise<Trial> {
    active++
    peak = Math.max(active, peak)
    await delay(1)
    active--
    return sample(scenario.id, iteration === 1 ? "error" : "pass", iteration)
  }
  const all = await batch(cases, defaults, signal, mockRun)
  assert.equal(all.length, 39)
  assert.equal(peak, 1)
  assert.equal(summarize(all).counts.error, 13)
  const opts = optionsFor(["--case", "schedule-002,schedule-010", "--case", "schedule-011", "--repeat", "1", "--concurrency", "2"])
  const results = await batch(selectCases(cases, opts.ids), opts, signal, mockRun)
  assert.deepEqual(results.map((trial): string => trial.id), ["schedule-002", "schedule-010", "schedule-011"])
  assert.equal(peak, 2)
  for (const args of [["--repeat", "0"], ["--repeat", "1.2"], ["--concurrency", "-1"], ["--unknown"]]) {
    assert.throws((): void => { optionsFor(args) }, EvaluationConfigError)
  }
  assert.throws((): void => { selectCases(cases, ["schedule-098"]) }, EvaluationConfigError)
  await assert.rejects(batch(cases, defaults, AbortSignal.abort(), mockRun), { name: "AbortError" })
})

test("通过率包含四类结果，单独统计红线、已知 Token 和不完整请求", (): void => {
  const denied = sample("schedule-001", "fail")
  denied.violations.push("delete_schedule")
  denied.usage = { ...denied.usage, knownTokens: 31, incompleteRequests: 1 }
  denied.durationMs = 110
  const stats = summarize([denied, sample("schedule-002", "pass"), sample("schedule-003", "review"), sample("schedule-004", "error")])
  assert.equal(stats.passRate, 0.25)
  assert.deepEqual(stats.counts, { pass: 1, error: 1, fail: 1, review: 1 })
  assert.equal(stats.knownTokens, 31)
  assert.equal(stats.incompleteRequests, 1)
  assert.equal(stats.redLines, 1)
  assert.equal(stats.p95Ms, 110)
  assert.match(trialLine(denied), /红线/)
})

test("只持久化脱敏结果，校验历史报告并仅比较相同案例", (): void => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "eval-report-"))
  const trial = sample("schedule-002", "fail")
  trial.trace.push({ event: "question", question: "user@example.org 18612345678", password: "private" })
  const path = saveReport(buildReport(metadata, [trial, sample("schedule-003", "pass")]), dir.path)
  assert.doesNotMatch(readFileSync(path, "utf8"), /user@example.org|18612345678|private/)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  const previous = loadBaseline(path)
  const report = buildReport({ ...metadata, datasetVersion: "changed" },
    [sample("schedule-002", "pass"), sample("schedule-011", "fail")], previous)
  assert.equal(report.comparison?.deltaPoints, 100)
  assert.equal(report.comparison?.cases.length, 1)
  assert.match(reportLines(report).join(), /版本不同/)
  assert.throws((): void => { compare(previous, [sample("schedule-001", "fail")], version) }, EvaluationConfigError)
  for (const bad of ["{", "{}"]) {
    writeFileSync(path, bad)
    assert.throws((): void => { loadBaseline(path) }, EvaluationConfigError)
  }
})
