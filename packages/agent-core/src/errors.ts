import { AgentError } from "@schedule/protocol"
export { AgentError } from "@schedule/protocol"

export class ConfigurationError extends AgentError {
  readonly code = "CONFIGURATION_ERROR"
}

export class ContextValidationError extends AgentError {
  readonly code = "INVALID_CONTEXT"
}

export class ModelRequestError extends AgentError {
  readonly code = "MODEL_REQUEST_FAILED"
}

export class ModelResponseError extends AgentError {
  readonly code = "INVALID_MODEL_RESPONSE"
}

export class ModelOutputLimitError extends AgentError {
  readonly code = "MODEL_OUTPUT_LIMIT"
}

export class RequestLimitError extends AgentError {
  readonly code = "REQUEST_LIMIT_REACHED"
}

export class ToolCallError extends AgentError {
  readonly code = "INVALID_TOOL_CALL"
}

export class PlanValidationError extends AgentError {
  readonly code = "INVALID_PLAN"
}

export class SchedulingError extends AgentError {
  readonly code = "NO_RUNNABLE_TASKS"
}

export class RetryExhaustedError extends AgentError {
  readonly code = "RETRIES_EXHAUSTED"
  readonly stage: string
  readonly retries: number

  constructor(stage: string, retries: number, cause: unknown) {
    super(`${stage} 重试 ${retries} 次后仍失败。${errorMessage(cause)}`, { cause })
    this.stage = stage
    this.retries = retries
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof AgentError ? error.message : "发生未预期的错误。"
}

export class ContextBudgetError extends AgentError {
  readonly code = "CONTEXT_BUDGET_EXCEEDED"
}

export class SummaryValidationError extends AgentError {
  readonly code = "INVALID_CONTEXT_SUMMARY"
}

export class ToolPermissionError extends AgentError {
  readonly code = "TOOL_PERMISSION_DENIED"
}

export class EvaluationConfigError extends AgentError {
  readonly code = "INVALID_EVALUATION_CONFIG"
}

export class EvaluationDatasetError extends AgentError {
  readonly code = "INVALID_EVALUATION_DATASET"
}

export class EvaluationBudgetError extends AgentError {
  readonly code = "EVALUATION_REQUEST_LIMIT"
}

export class EvaluationOutputError extends AgentError {
  readonly code = "INVALID_EVALUATION_OUTPUT"
}

export class SessionBusyError extends AgentError {
  readonly code = "SESSION_BUSY"
}

export class SessionClosedError extends AgentError {
  readonly code = "SESSION_CLOSED"
}

export class StaleInteractionError extends AgentError {
  readonly code = "INVALID_INTERACTION"
}

export class ScheduleValidationError extends AgentError {
  readonly code = "INVALID_SCHEDULE"
}

export class ScheduleStorageError extends AgentError {
  readonly code = "SCHEDULE_STORAGE_FAILED"
}

export class ScheduleConflictError extends AgentError {
  readonly code = "SCHEDULE_CONFLICT"
}

export class ScheduleNotFoundError extends AgentError {
  readonly code = "SCHEDULE_NOT_FOUND"
}
