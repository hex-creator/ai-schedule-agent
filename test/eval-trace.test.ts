import assert from "node:assert/strict"
import { test } from "node:test"
import { normalizeTrace } from "../eval/trace.ts"

test("旧追问合并为一对工具事件，保存回执仅出现一次，保留日程状态", (): void => {
  const input = { question: "哪天开会？", options: ["周一", "周二"] }
  const state = { status: "selected" }
  const events = normalizeTrace([
    { event: "call", name: "askUserQuestion", callId: "q", input },
    { event: "question", channel: "tool", ...input, decision: { kind: "answer", text: "周二" } },
    { event: "call", name: "update_schedule", callId: "u", input: {} },
    { event: "tool", name: "update_schedule", result: "保存成功" },
    { event: "response", result: "保存成功", state }
  ])
  assert.deepEqual(events, [
    { event: "tool_call", name: "askUserQuestion", callId: "q", input },
    { event: "tool_result", name: "askUserQuestion", callId: "q", result: { answer: "周二" } },
    { event: "tool_call", name: "update_schedule", callId: "u", input: {} },
    { event: "tool_result", name: "update_schedule", callId: "u", result: "保存成功", displayed: true, state }
  ])
  assert.deepEqual(normalizeTrace(events), events)
})

test("保留历史独立回答和文字追问，中断的工具追问不生成答复", (): void => {
  const events = normalizeTrace([
    { event: "call", name: "create_schedule", callId: "c", input: {} },
    { event: "tool", name: "create_schedule", result: "缺少信息" },
    { event: "response", result: "去哪里？" },
    { event: "question", channel: "text", question: "去哪里？", decision: { kind: "answer", text: "上海" } },
    { event: "user", input: "上海" },
    { event: "call", name: "askUserQuestion", callId: "q", input: { question: "事由？" } },
    { event: "question", channel: "tool", question: "事由？", decision: { kind: "review" } }
  ])
  assert.deepEqual(events.map((entry): string => entry.event), ["tool_call", "tool_result", "answer", "user", "tool_call"])
  assert.equal(events[2].clarification, true)
  assert.equal(events[2].result, "去哪里？")
})

test("同批日程查询按调用编号配对，直接展示结果时不重复记录合并文本", (): void => {
  const name = "query_schedules"
  const events = normalizeTrace([
    { event: "tool_call", name, callId: "a", input: { id: 1 } },
    { event: "tool_call", name, callId: "b", input: { id: 2 } },
    { event: "tool_result", name, callId: "a", result: "第一条" },
    { event: "tool_result", name, callId: "b", result: "第二条" },
    { event: "answer", result: "第一条\n\n第二条", state: {} }
  ])
  assert.equal(events.length, 4)
  assert.deepEqual(events.filter((event): boolean => event.displayed === true).map((event): unknown => event.callId), ["a", "b"])
})
