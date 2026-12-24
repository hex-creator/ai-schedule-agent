export type TokenCounts = {
  inputTokens: number | null
  cacheWriteTokens: number | null
  cacheReadTokens: number | null
  outputTokens: number | null
}

export type UsageSummary = TokenCounts & {
  requests: number
  retries: number
  incompleteRequests: number
  complete: boolean
  totalInputTokens: number | null
  totalTokens: number | null
  knownTokens: number
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function tokenCounts(usage: unknown): TokenCounts {
  const data = typeof usage === "object" && usage !== null ? usage : {}
  return {
    inputTokens: count("input_tokens" in data ? data.input_tokens : null),
    cacheWriteTokens: count("cache_creation_input_tokens" in data ? data.cache_creation_input_tokens : null),
    cacheReadTokens: count("cache_read_input_tokens" in data ? data.cache_read_input_tokens : null),
    outputTokens: count("output_tokens" in data ? data.output_tokens : null)
  }
}

function add(previous: number | null, next: number | null): number | null {
  return next === null ? previous : (previous ?? 0) + next
}

export class UsageCounter {
  private counts = tokenCounts(null)
  private requests = 0
  private retries = 0
  private incomplete = 0
  private inputComplete = true

  record(tokens: TokenCounts, retry: boolean, final: boolean): void {
    this.requests++
    if (retry) this.retries++
    const { inputTokens, cacheWriteTokens, cacheReadTokens, outputTokens } = tokens
    const missingInput = inputTokens === null || cacheWriteTokens === null || cacheReadTokens === null
    if (missingInput) this.inputComplete = false
    if (!final || missingInput || outputTokens === null) this.incomplete++
    this.counts = {
      inputTokens: add(this.counts.inputTokens, inputTokens),
      cacheWriteTokens: add(this.counts.cacheWriteTokens, cacheWriteTokens),
      cacheReadTokens: add(this.counts.cacheReadTokens, cacheReadTokens),
      outputTokens: add(this.counts.outputTokens, outputTokens)
    }
  }

  summary(): UsageSummary {
    const { inputTokens, cacheWriteTokens, cacheReadTokens, outputTokens } = this.counts
    const knownInput = (inputTokens ?? 0) + (cacheWriteTokens ?? 0) + (cacheReadTokens ?? 0)
    const knownTokens = knownInput + (outputTokens ?? 0)
    return {
      ...this.counts,
      requests: this.requests,
      retries: this.retries,
      incompleteRequests: this.incomplete,
      complete: this.incomplete === 0,
      totalInputTokens: this.inputComplete ? knownInput : null,
      totalTokens: this.incomplete === 0 ? knownTokens : null,
      knownTokens
    }
  }
}
