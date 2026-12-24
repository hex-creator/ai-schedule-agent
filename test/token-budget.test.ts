import assert from "node:assert/strict"
import { test } from "node:test"
import { ConfigurationError, ContextBudgetError } from "../packages/agent-core/src/errors.ts"
import { estimateInput, estimateMessage, estimateText, getModelLimits, inputLimit, outputLimit, thresholds } from "../packages/agent-core/src/token-budget.ts"

test("按 Unicode 码点估算文本，消息开销为 5，包含系统提示词和工具定义", (): void => {
  assert.equal(estimateText("abcd"), 1)
  assert.equal(estimateText("a中🙂"), 4)
  assert.equal(estimateText("中文"), 3)
  assert.equal(estimateMessage({ role: "user", content: "abcd" }), 6)
  const tools = [{ name: "query", input_schema: { type: "object" as const } }]
  const toolChoice = { type: "tool" as const, name: "query" }
  assert.equal(estimateInput([{ role: "user", content: "abcd" }], { system: "中文", tools, toolChoice }),
    9 + estimateText(JSON.stringify(tools)) + estimateText(JSON.stringify(toolChoice)))
})

test("图片与 PDF 按固定值估算，工具参数和执行结果也占用预算", (): void => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "sample" } } as const
  const pdf = { type: "document", source: { type: "base64", media_type: "application/pdf", data: "sample" } } as const
  assert.equal(estimateMessage({ role: "user", content: [image, pdf] }), 28805)
  const call = { type: "tool_use", name: "query", id: "a", input: { id: 1 } } as const
  assert.equal(estimateMessage({ role: "assistant", content: [call] }), 5 + estimateText(JSON.stringify(call)))
  assert.ok(estimateMessage({ role: "user", content: [
    { type: "tool_result", tool_use_id: "a", content: [image, pdf] }
  ] }) > 28805)
})

test("GLM-5.4 使用独立的上下文容量和输出上限", (): void => {
  const limits = getModelLimits("glm-5.4")
  assert.deepEqual(thresholds(limits), { triggerTokens: 850_000, targetTokens: 500_000, hardLimitTokens: 950_000 })
  assert.equal(outputLimit(limits, 1000), 128_000)
  assert.equal(outputLimit(limits, 900_000), 50_000)
})

test("输出额度取模型上限与剩余预算中的较小值，至少预留一个输出 Token", (): void => {
  const limits = getModelLimits("gpt-6-sol")
  assert.deepEqual(thresholds(limits), { triggerTokens: 892500, targetTokens: 525000, hardLimitTokens: 997500 })
  assert.equal(inputLimit(limits), 997499)
  assert.equal(outputLimit(limits, 4616), 128000)
  assert.equal(outputLimit(limits, 869500), 128000)
  assert.equal(outputLimit(limits, 869501), 127999)
  assert.equal(outputLimit(limits, 997499), 1)
  assert.throws((): number => outputLimit(limits, 997500), ContextBudgetError)
  assert.throws((): number => outputLimit(limits, 997501), ContextBudgetError)
  assert.throws((): void => { getModelLimits("unconfigured") }, ConfigurationError)
})
