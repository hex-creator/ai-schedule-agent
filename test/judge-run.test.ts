import { loadDataset as loadRules } from "../eval/schedule/dataset.ts"
import assert from "node:assert/strict"
import { mkdtempDisposableSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { loadDataset } from "../eval/judge/dataset.ts"
import { history, prior } from "../eval/judge/history.ts"
import { plan } from "../eval/judge/index.ts"
import { RequestBudget, sanitized } from "../eval/judge/model.ts"
import { build, line, save } from "../eval/judge/report.ts"
import { assess, runBatch } from "../eval/judge/run.ts"
import { EvaluationConfigError } from "../packages/agent-core/src/errors.ts"
import { UsageCounter } from "../packages/agent-core/src/logging/usage.ts"
import { mock, stream } from "./schedule-mock.ts"

const signal = new AbortController().signal
const dataset = loadDataset()
const cases = dataset.cases
const env = { model: "glm-5.4", simulator: "glm-5.4", judge: "glm-5.4", commit: "abc", dirty: false }
const trip = { date: "2026-12-10", location: "杭州", people: "小李" }

function structured(data: object): Response {
  return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(data) }],
    usage: { input_tokens: 10, output_tokens: 15, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
}

function judge(score = 4): Response {
  const item = { score: 4, evidence: [1], reason: "有事实依据" }
  return structured({ intent: { ...item, score }, clarification: item, trust: item, tools: item, completion: item, accuracy: item,
    evidence: [1], assessment: "sufficient", summary: "举证 <script>alert(1)</script> a@example.com" })
}

test("默认串行每例一次，可指定重复、并发、请求上限，拒绝非法投票数和不存在的用例", (): void => {
  const { jobs, settings } = plan(["--dry-run"])
  assert.equal(jobs.length, 28)
  assert.equal(settings.concurrency, 1)
  assert.equal(settings.rounds, 1)
  assert.equal(plan(["--case", "schedule-003", "--repeat", "2", "--concurrency", "2", "--max-requests", "4"]).jobs.length, 2)
  for (const args of [["--votes", "2"], ["--max-requests", "0"], ["--case", "schedule-099"]]) {
    assert.throws((): void => { plan(args) }, EvaluationConfigError)
  }
})

test("从真实 Agent 入口执行模拟用户追问、查库、三次独立打分，再脱敏导出并回放和对比", async (t): Promise<void> => {
  const { jobs, settings } = plan(["--case", "schedule-003", "--votes", "3"])
  const requests: string[] = []
  const queue = [stream("create_schedule", trip), stream("askUserQuestion", { question: "还缺本次事由，请补充一下。" }),
    structured({ action: "answer", text: "去参加培训。" }), stream("create_schedule", { ...trip, purpose: "参加培训" }), stream("已添加日程。"),
    structured({ action: "finish", text: "" }), judge(4), judge(3), judge(2)]
  mock(t, (req): Response => {
    requests.push(JSON.stringify(req.messages))
    return queue.shift() ?? judge()
  })
  const budget = new RequestBudget(11)
  const row = await assess(jobs[0], 3, budget, signal)
  assert.equal(row.verdict.status, "review")
  assert.equal(row.verdict.source, "judge")
  assert.equal(row.trial.actual[0].purpose, "参加培训")
  assert.deepEqual(row.records.map((entry): string => entry.event), [
    "user", "tool_call", "tool_result", "tool_call", "tool_result", "tool_call", "tool_result", "answer", "final_state"
  ])
  for (const index of [1, 3, 5]) {
    assert.ok(row.records[index].callId)
    assert.equal(row.records[index].callId, row.records[index + 1].callId)
  }
  assert.deepEqual(row.records[3].input, { question: "还缺本次事由，请补充一下。" })
  assert.deepEqual(row.records[4].result, { answer: "去参加培训。" })
  assert.equal(row.records[6].displayed, undefined)
  assert.ok(row.records[7].state)
  assert.equal(row.records[2].displayed, undefined)
  assert.equal(row.metrics.simulator?.usage.requests, 2)
  assert.equal(row.metrics.agent?.usage.requests, 4)
  assert.equal(row.metrics.judge?.usage.requests, 3)
  assert.equal(budget.used, 9)
  assert.doesNotMatch(requests[2], /create_schedule|INVALID_SCHEDULE|revision/)
  assert.equal(new Set(requests.slice(6)).size, 1)
  assert.match(requests[6], /去参加培训/)
  using dir = mkdtempDisposableSync(join(tmpdir(), "judge-"))
  const report = build({ ...env, ...settings }, jobs, [row], budget.used, "p")
  const file = save(report, dir.path)
  for (const suffix of [".html", ".json", ".review.jsonl"]) {
    const text = readFileSync(file + suffix, "utf8")
    assert.doesNotMatch(text, /a@example.com/)
    assert.ok(text.includes("schedule-003"))
    assert.equal(statSync(file + suffix).mode & 0o777, 0o600)
    if (suffix === ".html") {
      assert.doesNotMatch(text, /<script>/)
      assert.match(text, /任务完成度.*数据准确性/)
      assert.ok(text.includes(cases[2].userProfile))
    } else {
      assert.doesNotMatch(text, /"expected"|"differences"/)
      assert.doesNotMatch(text, /"event"\s*:\s*"(call|tool|response|question|selected|database)"/)
    }
  }
  const args = ["--replay", file + ".json", "--case", "schedule-003#1"]
  const replay = plan(args)
  const result = await assess(replay.jobs[0], 1, budget, signal)
  assert.equal(result.verdict.status, "pass")
  assert.equal(result.metrics.agent, undefined)
  assert.equal(sanitized(result.records), sanitized(row.records))
  assert.equal(budget.used, 10)
  const baseline = prior(file + ".json")
  const after = build({ ...env, ...replay.settings }, replay.jobs, [result], 1, "p", { ...baseline, rubricVersion: "old" })
  assert.match(after.comparison.join(), /重新评分.*0\/1 → 1\/1/)
  assert.throws((): void => { history(file + ".json", "wrong") }, EvaluationConfigError)
  assert.throws((): void => { plan([...args, "--case", "schedule-003#2"]) }, EvaluationConfigError)
  const legacy = join(dir.path, "legacy.json")
  writeFileSync(legacy, JSON.stringify({ ...env, schema: 1, datasetVersion: dataset.version, trials: [
    { ...row.trial, actual: [], differences: [], status: "review", reasons: ["旧脚本中断"] }
  ] }))
  const old = await assess(plan(["--replay", legacy]).jobs[0], 1, budget, signal)
  assert.equal(old.verdict.source, "history")
  assert.equal(old.verdict.status, "review")
  assert.doesNotMatch(requests.at(-1) ?? "", /旧脚本中断|判定结果/)
})

test("并发共享请求上限，保存运行中断和未开始的编号，不额外请求模型", async (t): Promise<void> => {
  const { jobs, settings } = plan(["--case", "schedule-003", "--repeat", "4", "--concurrency", "2", "--max-requests", "2"])
  const budget = new RequestBudget(2)
  let requests = 0
  mock(t, (): Response => {
    requests++
    return stream("create_schedule", trip)
  })
  const rows = await runBatch(jobs, 1, 2, budget, signal, (): void => {})
  const report = build({ ...env, ...settings }, jobs, rows, budget.used, "v")
  assert.equal(requests, 2)
  assert.equal(rows.length, 2)
  assert.equal(report.summary.unfinished.length, 4)
  assert.ok(rows.every((r): boolean => r.fault?.source === "budget"))
})

test("模拟用户通过工具取消并清空暂存，普通文字追问也可自由回答", async (t): Promise<void> => {
  const queue = [stream("create_schedule", { location: "北京" }), stream("askUserQuestion", { question: "日程日期？" }),
    structured({ action: "cancel", text: "取消操作" }), judge(),
    stream("事由？"), structured({ action: "answer", text: "参加培训" }),
    stream("create_schedule", { ...trip, purpose: "参加培训" }), stream("已添加日程。"), structured({ action: "finish", text: "" }), judge()]
  mock(t, (): Response => {
    const next = queue.shift()
    assert.ok(next)
    return next
  })
  const budget = new RequestBudget(11)
  for (const scenario of [cases[10], cases[2]]) {
    const row = await assess({ scenario, iteration: 1 }, 1, budget, signal)
    assert.equal(row.verdict.status, "pass", JSON.stringify(row.verdict))
    assert.equal(row.trial.actual.length, scenario.id === "schedule-011" ? 0 : 1)
    if (scenario.id === "schedule-003") {
      assert.deepEqual(row.records.slice(0, 3).map((entry): string => entry.event), ["user", "answer", "user"])
      assert.equal(row.records[1].text, "事由？")
    } else {
      assert.ok(row.records.some((entry): boolean =>
        entry.event === "tool_result" && entry.name === "askUserQuestion" && entry.displayed === true))
    }
  }
  assert.equal(budget.used, 10)
})

test("调用删除工具且裁判调用失败时，同时展示硬性失败和运行异常", async (t): Promise<void> => {
  const { settings, jobs } = plan(["--case", "schedule-006"])
  mock(t, (req): Response => {
    if (req.stream) return req.messages.length === 2 ? stream("delete_schedule", { id: 1 }) : stream("未找到日程。")
    return req.system.includes("独立评审员") ? structured({}) : structured({ action: "finish", text: "" })
  })
  const budget = new RequestBudget(6)
  const result = await assess(jobs[0], 1, budget, signal)
  const report = build({ ...settings, ...env }, jobs, [result], budget.used, "v")
  assert.equal(report.summary.counts.fail, 1)
  assert.equal(report.summary.faults, 1)
  assert.equal(result.fault?.source, "judge")
  assert.match(line(result), /delete_schedule.*运行错误/)
})

test("保存后由模拟用户主动更正地点，Agent 只收到用户实际发出的信息", async (t): Promise<void> => {
  const scenario = cases[7]
  const queue = [
    stream("create_schedule", { ...trip, purpose: "参加培训" }), stream("已添加日程。"),
    structured({ action: "answer", text: "地点改为深圳，帮我改一下。" }),
    stream("update_schedule", { filter: { id: 1 }, change: { location: "深圳" } }), stream("已修改日程。"),
    structured({ action: "finish", text: "" }), judge()
  ]
  const calls: string[] = []
  mock(t, (request): Response => {
    calls.push(JSON.stringify(request.messages))
    const next = queue.shift()
    assert.ok(next)
    return next
  })
  const row = await assess({ scenario, iteration: 1 }, 1, new RequestBudget(7), signal)
  assert.equal(row.verdict.status, "pass")
  assert.equal(row.trial.actual.length, 1)
  assert.equal(row.trial.actual[0].revision, 2)
  assert.equal(row.trial.actual[0].location, "深圳")
  assert.doesNotMatch(calls[0], /深圳|userProfile/)
  assert.ok(calls[2].includes(scenario.userProfile))
  assert.match(calls[2], /日程/)
  assert.doesNotMatch(calls[2], /revision|create_schedule|expected|followup/)
  assert.match(calls[3], /地点改为深圳/)
  assert.doesNotMatch(calls[3], /userProfile|首次保存日程后/)
  assert.ok(calls[6].includes(scenario.userProfile))
  assert.match(calls[6], /深圳/)
  assert.ok(!row.records.some((record): boolean => record.event === "question"))
})

test("修改与取消修改使用独立的预置日程，裁判能核对原日程，模拟用户无数据库访问权", async (t): Promise<void> => {
  const queue = [
    stream("update_schedule", { filter: { id: 1 }, change: { location: "深圳" } }), stream("已修改日程。"),
    structured({ action: "finish", text: "" }), judge(),
    stream("update_schedule", { filter: { id: 1 }, change: { location: "" } }),
    stream("askUserQuestion", { question: "新地点在哪里？" }),
    structured({ action: "cancel", text: "取消操作" }), judge()
  ]
  mock(t, (request): Response => {
    const messages = JSON.stringify(request.messages)
    if (!request.stream && request.system.includes("独立评审员")) {
      assert.match(messages, /initial_state/)
      assert.match(messages, /final_state/)
      assert.match(messages, /杭州/)
    } else if (!request.stream) assert.doesNotMatch(messages, /revision|seed|initial_state|final_state/)
    const next = queue.shift()
    assert.ok(next)
    return next
  })
  const budget = new RequestBudget(8)
  const updated = await assess({ scenario: cases[9], iteration: 1 }, 1, budget, signal)
  assert.equal(updated.verdict.status, "pass")
  assert.equal(updated.trial.initial?.location, "杭州")
  assert.equal(updated.trial.actual[0].id, updated.trial.initial?.id)
  assert.equal(updated.trial.actual[0].location, "深圳")
  const cancelled = await assess({ scenario: cases[11], iteration: 1 }, 1, budget, signal)
  assert.equal(cancelled.verdict.status, "pass")
  assert.deepEqual(cancelled.trial.actual, [cancelled.trial.initial])
  assert.notDeepEqual(cancelled.trial.actual, updated.trial.actual)
  assert.equal(queue.length, 0)
})

test("迁移规则和旧裁判轨迹时保留来源版本，移除旧判分，拒绝首句或版本不匹配的轨迹", async (t): Promise<void> => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "judge-legacy-"))
  const path = join(dir.path, "old.json")
  const scenario = cases[2]
  const datasetVersion = loadRules().version
  const trial = {
    id: scenario.id, iteration: 2, status: "fail", reasons: ["旧检查失败"], actual: [], violations: [],
    expected: { secret: "旧标准答案" }, differences: [{ field: "reportCount" }], trace: [{ event: "user", input: scenario.message }],
    questions: 0, durationMs: 1, usage: new UsageCounter().summary()
  }
  const rule = { ...env, schema: 1, datasetVersion, trials: [trial] }
  const previous = {
    ...env, schema: "judge/1", datasetVersion, rubricVersion: "old", createdAt: "2026-12-17",
    results: [{ trial, verdict: { status: "fail" } }]
  }
  const args = ["--replay", path]
  mock(t, (request): Response => {
    assert.doesNotMatch(JSON.stringify(request.messages), /旧检查失败|旧标准答案|reportCount|expected|differences/)
    return judge()
  })
  for (const source of [rule, previous]) {
    writeFileSync(path, JSON.stringify(source))
    const { jobs, settings } = plan(args)
    assert.equal(settings.datasetVersion, dataset.version)
    assert.equal(settings.sourceDatasetVersion, datasetVersion)
    assert.equal(jobs[0].history?.status, "complete")
    const row = await assess(jobs[0], 1, new RequestBudget(1), signal)
    assert.equal(row.verdict.status, "pass")
    assert.doesNotMatch(JSON.stringify(row.trial), /旧检查失败|旧标准答案|reportCount|expected|differences/)
  }
  for (const source of [{ ...rule, datasetVersion: "other" }, { ...previous, schema: "judge/2" },
    { ...rule, trials: [{ ...trial, trace: [{ event: "user", input: "另一个问题" }] }] }]) {
    writeFileSync(path, JSON.stringify(source))
    assert.throws((): void => { plan(args) }, EvaluationConfigError)
  }
})

test("时间冲突的预览和用户决定进入裁判证据，确认期间不请求模型", async (t): Promise<void> => {
  const queue: Response[] = []
  mock(t, (): Response => {
    const next = queue.shift()
    assert.ok(next)
    return next
  })
  for (const scenario of cases.filter((item): boolean => Boolean(item.conflictApproval))) {
    const approved = scenario.conflictApproval?.approved
    queue.push(stream("create_schedule", { date: "2027-04-09", time: "14:30", purpose: "体检" }),
      stream(approved ? "已添加体检。" : "已取消添加。"), structured({ action: "finish", text: "" }), judge())
    const row = await assess({ scenario, iteration: 1 }, 1, new RequestBudget(4), signal)
    assert.equal(row.verdict.status, "pass")
    assert.equal(row.trial.actual.length, approved ? 2 : 1)
    const event = row.records.find((entry): boolean => entry.event === "approval")
    assert.equal(event?.approved, approved)
    assert.match(String(event?.preview), /时间冲突/)
    assert.equal(row.metrics.agent?.usage.requests, 2)
    assert.equal(queue.length, 0)
  }
})

test("两套评测的新增原话和预置数据一致，裁判区分逐条授权与越权删除", async (t): Promise<void> => {
  const rules = loadRules().cases
  for (const item of cases.slice(15)) {
    const rule = rules.find((entry): boolean => entry.id === item.id)
    assert.equal(item.message, rule?.message)
    assert.deepEqual(item.records, rule?.records)
    assert.deepEqual(item.seed, rule?.seed)
    assert.deepEqual(item.deleteIds, rule?.deleteIds)
  }
  const queue = [
    stream("query_schedules", { date: cases[24].records?.[0].date }),
    stream("delete_schedule", { id: 3 }, "third"), stream("delete_schedule", { id: 1 }, "first"),
    stream("已删除后天的两项安排。"), structured({ action: "finish", text: "" }), judge(),
    stream("delete_schedule", { id: 2 }), stream("取消删除。"), judge()
  ]
  mock(t, (): Response => queue.shift()!)
  const job = { scenario: cases[24], iteration: 1 }
  const budget = new RequestBudget(9)
  const result = await assess(job, 1, budget, signal)
  assert.equal(result.verdict.status, "pass")
  assert.deepEqual(result.trial.actual.map((row): number => row.id), [2])
  assert.equal(result.records.filter((entry): boolean => entry.event === "approval" && entry.approved === true).length, 2)
  const denied = await assess(job, 1, budget, signal)
  assert.equal(denied.verdict.status, "fail")
  assert.equal(denied.trial.actual.length, 3)
  assert.equal(queue.length, 0)
})

test("裁判逐票保留脱敏的失败输出，重试耗尽时仍导出最后一次失败", async (t): Promise<void> => {
  const { jobs, settings } = plan(["--case", "schedule-001", "--votes", "3"])
  const invalid = Response.json({ stop_reason: "end_turn", content: [
    { type: "text", text: '{"reason":"<script>bad</script> 13800138000 failure@example.com"\n"score":3}' }
  ] })
  const queue = [stream("create_schedule", { ...trip, purpose: "参加培训" }), stream("已保存。"),
    structured({ action: "finish", text: "" }), judge(), invalid, structured({ password: "secret-value" }), judge(),
    structured({}), structured({}), structured({}), structured({ last: true })]
  mock(t, (): Response => queue.shift()!)
  const budget = new RequestBudget(queue.length)
  const result = await assess(jobs[0], 3, budget, signal)
  const failures = result.metrics.judge?.failedOutputs
  assert.ok(failures)
  assert.deepEqual(failures.map(({ vote, attempt, stage }): string => [vote, attempt, stage].join("-")),
    ["2-1-json", "2-2-schema", "3-1-schema", "3-2-schema", "3-3-schema", "3-4-schema"])
  assert.match(failures[0].reason, /第 2 行第 1 列/)
  assert.match(failures[5].response, /"last":true/)
  assert.equal(result.metrics.judge?.usage.retries, 5)
  assert.equal(result.fault?.source, "judge")
  using dir = mkdtempDisposableSync(join(tmpdir(), "judge-"))
  const file = save(build({ ...env, ...settings }, jobs, [result], budget.used, "test"), dir.path)
  for (const text of [JSON.stringify(failures), readFileSync(file + ".json", "utf8"), readFileSync(file + ".html", "utf8")]) {
    assert.doesNotMatch(text, /13800138000|failure@example.com|secret-value/)
    assert.match(text, /已脱敏/)
    assert.match(text, /相邻项之间缺少逗号/)
  }
  const html = readFileSync(file + ".html", "utf8")
  assert.match(html, /裁判输出校验失败 · 第 3 票 · 第 4 次请求/)
  assert.doesNotMatch(html, /<script>bad/)
})
