import type { TraceEvent } from "./session.ts"

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function questionResult(value: unknown): unknown {
  if (typeof value !== "string" || !value.startsWith("{")) return value
  try {
    const parsed: unknown = JSON.parse(value)
    if (record(parsed) && typeof parsed.answer === "string") return { answer: parsed.answer }
  } catch {
    return value
  }
  return value
}

function finish(events: TraceEvent[], entry: TraceEvent): void {
  const last = events.at(-1)
  if (last?.event === "tool_result") {
    let first = events.length - 1
    while (events[first - 1]?.event === "tool_result") first--
    const group = events.slice(first)
    if (group.every((item): boolean => typeof item.result === "string") &&
      group.map((item): unknown => item.result).join("\n\n") === entry.result) {
      for (const item of group) item.displayed = true
      last.state = entry.state
      return
    }
    if (last.cancelled === true && last.result === null) {
      last.result = entry.result
      last.displayed = true
      last.state = entry.state
      return
    }
  }
  events.push({ ...entry, event: "answer" })
}

export function normalizeTrace(trace: readonly TraceEvent[]): TraceEvent[] {
  const events: TraceEvent[] = []
  const pending: TraceEvent[] = []
  for (const entry of trace) {
    if (entry.event === "api" || entry.event === "user") pending.length = 0
    if (entry.event === "call" || entry.event === "tool_call") {
      const call = { ...entry, event: "tool_call" }
      pending.push(call)
      events.push(call)
    } else if (entry.event === "tool" || entry.event === "tool_result") {
      const index = pending.findIndex((call): boolean => call.name === entry.name &&
        (entry.callId === undefined || call.callId === entry.callId))
      const call = index < 0 ? undefined : pending.splice(index, 1)[0]
      const result = entry.name === "askUserQuestion" ? questionResult(entry.result) : entry.result
      const normalized: TraceEvent = { event: "tool_result", name: entry.name, callId: entry.callId ?? call?.callId, result }
      if (entry.displayed === true) normalized.displayed = true
      if (entry.state !== undefined) normalized.state = entry.state
      if (entry.cancelled === true) normalized.cancelled = true
      events.push(normalized)
    } else if (entry.event === "question") {
      const previous = events.at(-1)
      if (entry.channel === "text") {
        if (previous?.event === "answer") previous.clarification = true
        else events.push({ event: "answer", result: entry.question, clarification: true })
        continue
      }
      const name = "askUserQuestion"
      const call = pending.find((item): boolean => item.name === name)
      const callId = call?.callId ?? "legacy-" + events.length
      if (!call) events.push({ event: "tool_call", name, callId, input: { question: entry.question, options: entry.options } })
      else {
        call.callId = callId
        pending.splice(pending.indexOf(call), 1)
      }
      const decision = entry.decision
      if (record(decision) && decision.kind === "answer" && typeof decision.text === "string") {
        events.push({ event: "tool_result", name, callId, result: { answer: decision.text } })
      } else if (record(decision) && decision.kind === "cancel") {
        events.push({ event: "tool_result", name, callId, cancelled: true, result: null })
      }
    } else if (entry.event === "response" || entry.event === "answer") {
      finish(events, entry)
    } else {
      events.push({ ...entry })
    }
  }
  return events
}
