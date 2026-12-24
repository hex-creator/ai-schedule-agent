export type ModelLimits = {
  contextWindow: number
  maxOutputTokens: number
}

export const modelLimits: Readonly<Record<string, ModelLimits>> = {
  "gpt-6-sol": { contextWindow: 1_050_000, maxOutputTokens: 128_000 },
  "glm-5.4": { contextWindow: 1_000_000, maxOutputTokens: 128_000 }
}

export const contextRatios = { trigger: 0.85, target: 0.5, hardLimit: 0.95 } as const

