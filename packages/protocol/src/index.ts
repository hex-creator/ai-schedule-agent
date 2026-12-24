export { commandsFor, type SlashCommand } from "./commands.ts"

type BaseTask = {
  id: string
  description: string
  dependsOn: string[]
}

export type ScheduleFilter = {
  id?: number
  date?: string
  from?: string
  to?: string
  fromTime?: string
  toTime?: string
  time?: string
  people?: string
  location?: string
  purpose?: string
}

export type Task = BaseTask & (
  | { type: "tool", tool: "query_schedules", input: ScheduleFilter }
  | { type: "llm", instruction: string }
)

export type Plan = { goal: string, tasks: Task[] }

export type PlanEvent =
  | { type: "plan", plan: Plan }
  | { type: "start", task: Task }
  | { type: "complete", task: Task, result: string, completed: number }
  | { type: "retry", stage: string, retry: number, maxRetries: number, reason: string }

export type Progress = (event: PlanEvent) => void

export type UserQuestion = { question: string, options?: string[] }

export type TurnCommand = { type: "chat", content: string } | { type: "compact" }

export type InteractionReply = { turnId: string, requestId: string } & (
  | { type: "answer", answer?: string }
  | { type: "approve", approved: boolean }
)

export type AgentCommand = TurnCommand | InteractionReply
  | { type: "cancel", turnId: string }
  | { type: "clear" | "dismiss" }

export type EventData =
  | { type: "turn.started", action: TurnCommand["type"] }
  | { type: "model.started" | "output.ended" | "compaction.started" }
  | { type: "answer.delta" | "answer.local", text: string }
  | { type: "tool.started", name: string }
  | { type: "tool.result", name: string, input: unknown, result: string, callId: string }
  | { type: "plan.progress", progress: PlanEvent }
  | { type: "plan.rejected", attempt: number, input: unknown }
  | { type: "context.usage", fraction: number }
  | { type: "question.requested", requestId: string, question: UserQuestion }
  | { type: "approval.requested", requestId: string, preview: string, label: string }
  | { type: "turn.completed", action: "chat", answer: string }
  | { type: "turn.completed", action: "compact", summary?: { beforeTokens: number, afterTokens: number, compressedTurns: number } }
  | { type: "turn.cancelled" }
  | { type: "turn.failed", code: string, message: string }

export type AgentEvent = EventData & { sessionId: string, turnId: string, sequence: number }

export * from "./errors.ts"

export type Dispatcher = {
  dispatch(command: AgentCommand, onEvent?: (event: AgentEvent) => void | Promise<void>, signal?: AbortSignal): Promise<void>
}
