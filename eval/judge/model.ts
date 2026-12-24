import { jsonProblem } from "./json-problem.ts"
import type { ValidateFunction } from "ajv"
import { EvaluationBudgetError, EvaluationConfigError, EvaluationOutputError } from "@schedule/agent-core/errors"
import { LogSession } from "@schedule/agent-core/logging/session"
import { redact } from "@schedule/agent-core/logging/redact"
import type { UsageSummary } from "@schedule/agent-core/logging/usage"
import { readAnswer, requestModel, type ModelConnection } from "@schedule/agent-core/model"
import { withRetries } from "@schedule/agent-core/scheduler"
import { getModelLimits } from "@schedule/agent-core/token-budget"

export type Role = "judge" | "simulator"
type FailedOutput = {
  vote: number
  attempt: number
  stage: "json" | "schema" | "validation"
  reason: string
  response: string
}
export type Metrics = {
  usage: UsageSummary
  durationMs: number
  retryReasons?: string[]
  failedOutputs?: FailedOutput[]
}

export function connection(role: Role): ModelConnection {
  const prefix = role.toUpperCase()
  const model = process.env[prefix + "_MODEL"] || process.env.ANTHROPIC_MODEL || "glm-5.4"
  getModelLimits(model)
  const url = process.env[prefix + "_BASE_URL"]
  const token = process.env[prefix + "_AUTH_TOKEN"]
  const key = process.env[prefix + "_API_KEY"]
  if (url && !token && !key) throw new EvaluationConfigError(prefix + " 独立接口需要独立凭据。")
  const own = Boolean(token || key)
  return {
    ANTHROPIC_MODEL: model, ANTHROPIC_BASE_URL: url || process.env.ANTHROPIC_BASE_URL,
    ANTHROPIC_AUTH_TOKEN: own ? token : process.env.ANTHROPIC_AUTH_TOKEN,
    ANTHROPIC_API_KEY: own ? key : process.env.ANTHROPIC_API_KEY
  }
}

export class RequestBudget {
  used = 0
  readonly limit: number

  constructor(limit: number) {
    this.limit = limit
  }

  take(): void {
    if (this.used >= this.limit) throw new EvaluationBudgetError("已达到整批模型请求上限。")
    this.used++
  }
}

export function sanitized(data: unknown): string {
  return JSON.stringify(redact(data))
}

export type Contract<T> = {
  system: string
  schema: Record<string, unknown>
  validate: ValidateFunction<T>
  check(value: T): void
}

export class Evaluator {
  readonly role: Role
  readonly session: LogSession
  private durationMs = 0
  private readonly retryReasons: string[] = []
  private readonly failedOutputs: FailedOutput[] = []
  private generation = 0

  constructor(role: Role, budget: RequestBudget) {
    this.role = role
    this.session = new LogSession((_, fields): void => {
      if (fields.event === "api.request") budget.take()
      if (typeof fields.durationMs === "number") this.durationMs += fields.durationMs
    })
  }

  metrics(): Metrics {
    const metrics: Metrics = { durationMs: this.durationMs, usage: this.session.usage.summary(), retryReasons: [...this.retryReasons] }
    if (this.failedOutputs.length) metrics.failedOutputs = [...this.failedOutputs]
    return metrics
  }

  async generate<T>(contract: Contract<T>, input: object, signal: AbortSignal): Promise<T> {
    const vote = ++this.generation
    const turn = this.session.startTurn()
    const content = sanitized(input)
    let feedback = ""
    return withRetries<T>(this.role === "judge" ? "裁判评分" : "模拟用户回复", signal, (event): void => {
      if (event.type === "retry") this.retryReasons.push(event.reason)
    }, async (attempt): Promise<T> => {
      const result = await requestModel([{ role: "user", content }], {
        connection: connection(this.role), stage: this.role, signal, attempt: attempt + 1, turn,
        system: contract.system + feedback, outputConfig: { format: { type: "json_schema", schema: contract.schema } }
      })
      if (result.content.some((block): boolean => block.type === "tool_use")) {
        throw new EvaluationOutputError("评测角色禁止调用工具。")
      }
      const text = readAnswer(result)
      const recordFailure = (stage: FailedOutput["stage"], reason: string): void => {
        if (this.role !== "judge") return
        const response = redact(text)
        if (typeof response === "string") this.failedOutputs.push({ vote, attempt: attempt + 1, stage, reason, response })
      }
      let data: unknown
      const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n\s*```$/i.exec(text)
      const source = fenced?.[1] ?? text
      try {
        data = JSON.parse(source)
      } catch (cause) {
        const reason = this.role === "judge" ? jsonProblem(source) : "评测结果不是有效 JSON。"
        recordFailure("json", reason)
        feedback = "\n" + (this.role === "judge" ? reason : "") + "请只返回一个有效 JSON 对象。不要使用 Markdown，不要输出额外文字。"
        throw new EvaluationOutputError(reason, { cause })
      }
      let stage: FailedOutput["stage"] = "schema"
      try {
        if (!contract.validate(data)) {
          const issue = contract.validate.errors?.[0]
          if (this.role === "judge" && issue?.instancePath === "/clarification" && issue.keyword === "type") {
            throw new EvaluationOutputError("clarification 必须是含 score、reason 和 evidence 的对象。无需追问且未追问时，仅将 clarification.score 设为 null。")
          }
          const location = issue?.schemaPath ?? "#"
          const missing: unknown = issue?.params.missingProperty
          const detail = typeof missing === "string" ? "缺少字段 " + missing : "字段不符合 " + location
          throw new EvaluationOutputError(detail + "。请严格遵循给定的 JSON Schema。")
        }
        stage = "validation"
        contract.check(data)
      } catch (cause) {
        if (cause instanceof EvaluationOutputError) {
          recordFailure(stage, cause.message)
          feedback = "\n上次输出校验失败。" + cause.message
        }
        throw cause
      }
      return data
    })
  }
}
