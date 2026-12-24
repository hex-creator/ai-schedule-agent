import assert from "node:assert/strict"
import { Ajv, type JTDDataType } from "ajv/dist/jtd.js"

const ajv = new Ajv()
const text = { type: "string" } as const
const named = { properties: { name: text }, additionalProperties: true } as const

function jsonParser<const S extends object>(schema: S): (source: unknown) => JTDDataType<S> {
  const parse = ajv.compileParser<JTDDataType<S>>(schema)
  return (source: unknown): JTDDataType<S> => {
    assert.ok(typeof source === "string", "需要 JSON 字符串。")
    const value = parse(source)
    assert.ok(value !== undefined, parse.message)
    return value
  }
}

const requestSchema = {
  properties: {
    system: text,
    messages: { elements: { properties: { role: text, content: {} }, additionalProperties: true } },
    max_tokens: { type: "uint32" }
  },
  optionalProperties: {
    stream: { type: "boolean" },
    tools: { elements: named },
    tool_choice: { properties: { type: text }, optionalProperties: { name: text }, additionalProperties: true },
    output_config: {
      properties: {
        format: { properties: { type: { enum: ["json_schema"] }, schema: { values: {} } } }
      }
    }
  },
  additionalProperties: true
} as const

export const parseRequest = jsonParser<typeof requestSchema>(requestSchema)
export type ModelRequest = ReturnType<typeof parseRequest>

export function planToolResponse(goal = "分项查询日程并分析"): Response {
  return Response.json({
    stop_reason: "tool_use",
    content: [{ type: "tool_use", name: "plan_and_execute", id: "delegate", input: { goal } }]
  })
}

const toolResults = {
  elements: {
    properties: { type: { enum: ["tool_result"] }, tool_use_id: text, content: text },
    optionalProperties: { is_error: { type: "boolean" } }
  }
} as const

const validateResults = ajv.compile<JTDDataType<typeof toolResults>>(toolResults)

export function lastToolResults(messages: ModelRequest["messages"]): JTDDataType<typeof toolResults> {
  const content = messages.at(-1)?.content
  assert.ok(validateResults(content), ajv.errorsText(validateResults.errors))
  return content
}

const taskResultsSchema = { elements: { properties: { id: text, description: text, result: text } } } as const
const analysisSchema = { properties: { goal: text, instruction: text, inputs: taskResultsSchema } } as const

export const parseTaskResults = jsonParser<typeof taskResultsSchema>(taskResultsSchema)
export const parseAnalysis = jsonParser<typeof analysisSchema>(analysisSchema)

export function parseTurnRequest(source: unknown): ModelRequest {
  const request = parseRequest(source)
  assert.doesNotMatch(request.system, /<system-reminder>/)
  if (request.output_config) {
    assert.doesNotMatch(JSON.stringify(request.messages), /<system-reminder>/)
    return request
  }
  const index = request.messages.findLastIndex((message): boolean =>
    message.role === "user" && typeof message.content === "string")
  assert.ok(index > 0)
  const [reminder] = request.messages.splice(index - 1, 1)
  assert.equal(reminder.role, "user")
  assert.ok(typeof reminder.content === "string")
  assert.match(reminder.content, /^<system-reminder>\n[\s\S]*\n<\/system-reminder>$/)
  assert.doesNotMatch(JSON.stringify(request.messages), /<system-reminder>/)
  return request
}
