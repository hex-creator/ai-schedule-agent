import assert from "node:assert/strict"
import { test } from "node:test"
import { loadDataset } from "../eval/judge/dataset.ts"
import { judgeContract, type Vote } from "../eval/judge/scoring.ts"
import { connection, Evaluator, RequestBudget } from "../eval/judge/model.ts"
import { ModelParticipant } from "../eval/judge/participant.ts"
import { EvaluationBudgetError, EvaluationConfigError, RetryExhaustedError } from "../packages/agent-core/src/errors.ts"
import { parseRequest } from "./model-request.ts"

const { cases } = loadDataset()
const signal = new AbortController().signal
const env = { ANTHROPIC_MODEL: "glm-5.4", ANTHROPIC_AUTH_TOKEN: "agent-credential" }

function answer(value: unknown, stop_reason = "end_turn"): Response {
  return Response.json({ stop_reason, content: [{ type: "text", text: JSON.stringify(value) }] })
}

test("模拟用户只能看到对话和允许的事实，使用独立凭据，格式和动作错误最多重试三次", async (t): Promise<void> => {
  t.mock.property(process, "env", { ...env, SIMULATOR_BASE_URL: "https://simulator.invalid" })
  assert.throws((): ReturnType<typeof connection> => connection("simulator"), EvaluationConfigError)
  process.env.SIMULATOR_API_KEY = "role-credential"
  const budget = new RequestBudget(4)
  const user = new ModelParticipant(cases[2], budget)
  const answers = [answer({}, "max_tokens"), answer({}), answer({ action: "cancel", text: "继续" }),
    answer({ action: "answer", text: "这次去参加培训。" })]
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers)
    assert.equal(headers.get("authorization"), "Bearer role-credential")
    const body = parseRequest(init.body)
    assert.equal(body.tools, undefined)
    assert.equal(body.output_config?.format.type, "json_schema")
    assert.doesNotMatch(JSON.stringify(body.messages), /seed|answers|expected|aliases|revision|known|trace|grading/)
    assert.match(JSON.stringify(body.messages), /参加培训/)
    const next = answers.shift()
    assert.ok(next)
    return next
  })
  assert.deepEqual(await user.respond("请问日程事由？", "tool", signal), { kind: "answer", text: "这次去参加培训。" })
  assert.equal(user.model.metrics().usage.retries, 3)
  await assert.rejects(user.respond("补充一下", "tool", signal), EvaluationBudgetError)
  assert.equal(budget.used, 4)
})


test("模拟用户异常耗尽、用户中止和追问次数上限都停止请求", async (t): Promise<void> => {
  t.mock.property(process, "env", env)
  const budget = new RequestBudget(20)
  const user = new ModelParticipant(cases[10], budget)
  t.mock.method(globalThis, "fetch", async (): Promise<Response> => answer({ action: "finish", text: "" }))
  await assert.rejects(user.respond("日期？", "tool", signal), RetryExhaustedError)
  await assert.rejects(user.respond("日期？", "tool", AbortSignal.abort()), { name: "AbortError" })
  user.questions = 5
  assert.equal((await user.respond("日期？", "tool", signal))?.kind, "fail")
  assert.equal(budget.used, 4)
})

test("兼容整段 JSON 代码块，多余文字和缺少字段仍须重试并记录原因", async (t): Promise<void> => {
  t.mock.property(process, "env", env)
  const user = new ModelParticipant(cases[2], new RequestBudget(3))
  const json = JSON.stringify({ action: "answer", text: "去参加培训。" })
  const contents = ["解答 " + json, "{}", "```json\n" + json + "\n```"]
  t.mock.method(globalThis, "fetch", async (): Promise<Response> => Response.json({
    stop_reason: "end_turn", content: [{ type: "text", text: contents.shift() }]
  }))
  assert.deepEqual(await user.respond("事由？", "tool", signal), { kind: "answer", text: "去参加培训。" })
  assert.deepEqual(user.model.metrics().retryReasons, [
    "评测结果不是有效 JSON。", "缺少字段 action。请严格遵循给定的 JSON Schema。"
  ])
})

test("第五次追问后仍可接收最终文本，阻止继续提供第六次答复", async (t): Promise<void> => {
  t.mock.property(process, "env", env)
  const user = new ModelParticipant(cases[2], new RequestBudget(2))
  user.questions = 5
  const decisions = [answer({ action: "finish", text: "" }), answer({ action: "answer", text: "参加培训" })]
  t.mock.method(globalThis, "fetch", async (): Promise<Response> => decisions.shift()!)
  assert.equal(await user.respond("已完成。", "text", signal), undefined)
  assert.equal((await user.respond("请补充事由。", "text", signal))?.kind, "fail")
})

test("裁判重试仅反馈 JSON 错误位置和修正建议，错误字段类型给出具体结构", async (t): Promise<void> => {
  t.mock.property(process, "env", env)
  const judge = new Evaluator("judge", new RequestBudget(3))
  const item = { score: 4, reason: "符合要求", evidence: [1] }
  const vote = { intent: item, tools: item, trust: item, completion: item, accuracy: item,
    clarification: item, assessment: "sufficient", summary: "完成", evidence: [1] }
  const replies = [Response.json({ stop_reason: "end_turn", content: [
    { type: "text", text: '{"secret":"禁止回传"\n"b":1}' }
  ] }), answer({ ...vote, clarification: null }), answer(vote)]
  const prompts: string[] = []
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => {
    prompts.push(parseRequest(init.body).system)
    return replies.shift()!
  })
  const contract = judgeContract([{ id: 1, event: "user" }])
  assert.deepEqual(await judge.generate<Vote>(contract, {}, signal), vote)
  assert.match(prompts[1], /第 2 行第 1 列，相邻项之间缺少逗号/)
  assert.doesNotMatch(prompts.join(), /禁止回传/)
  assert.match(prompts[2], /上次输出校验失败。clarification 必须是含 score、reason 和 evidence 的对象/)
  assert.doesNotMatch(prompts[2], /缺少逗号/)
})
