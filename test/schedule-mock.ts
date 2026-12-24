import type { TestContext } from "node:test"
import { parseRequest, type ModelRequest } from "./model-request.ts"

export function stream(name: string, params?: object, id = name): Response {
  function event(type: string, values: object = {}): string {
    return `event: ${type}\ndata: ${JSON.stringify({ type, ...values })}\n\n`
  }
  const block = params ? { type: "tool_use", name, id, input: {} } : { type: "text", text: "" }
  const delta = params ? { type: "input_json_delta", partial_json: JSON.stringify(params) } : { type: "text_delta", text: name }
  return new Response(event("message_start", { message: { role: "assistant", content: [], usage: {
    input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0
  } } }) + event("content_block_start", { index: 0, content_block: block }) +
    event("content_block_delta", { index: 0, delta }) + event("content_block_stop", { index: 0 }) +
    event("message_delta", { delta: { stop_reason: params ? "tool_use" : "end_turn" }, usage: { output_tokens: 5 } }) +
    event("message_stop"), { headers: { "content-type": "text/event-stream" } })
}

export function mock(t: TestContext, respond: (request: ModelRequest) => Response): void {
  t.mock.property(process, "env", { ANTHROPIC_MODEL: "glm-5.4", ANTHROPIC_AUTH_TOKEN: "test" })
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit): Promise<Response> => respond(parseRequest(init.body)))
}
