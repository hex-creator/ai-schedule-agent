import type Anthropic from "@anthropic-ai/sdk"
import { Stream } from "@anthropic-ai/sdk/streaming"
import { MessageStream } from "@anthropic-ai/sdk/lib/MessageStream"

export function readModelStream(events: Stream<Anthropic.MessageStreamEvent>): MessageStream {
  async function* withoutDuplicateStart(): AsyncGenerator<Anthropic.MessageStreamEvent, void, unknown> {
    let previousType: string | undefined
    let outputTokens: number | undefined
    for await (const event of events) {
      if (event.type === "message_start" && previousType === "message_start") continue
      if (event.type === "message_start") {
        if (!event.message.usage) Object.assign(event.message, { usage: {} })
        outputTokens = event.message.usage.output_tokens
      }
      if (event.type === "message_delta") {
        outputTokens = event.usage?.output_tokens ?? outputTokens
        Object.assign(event, { usage: { ...event.usage, output_tokens: outputTokens } })
      }
      previousType = event.type
      yield event
    }
  }
  const stream = new Stream(withoutDuplicateStart, events.controller)
  return MessageStream.fromReadableStream(stream.toReadableStream())
}
