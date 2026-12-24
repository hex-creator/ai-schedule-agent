import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { loadProjectEnv } from "@schedule/agent-core/env"
import { errorMessage, EvaluationConfigError } from "@schedule/agent-core/errors"
import { getModelLimits } from "@schedule/agent-core/token-budget"
import { loadDataset, type ScheduleCase } from "./dataset.ts"
import { buildReport, loadBaseline, reportLines, saveReport, trialLine } from "./report.ts"
import { runTrial, type Trial } from "./trial.ts"

type Options = { repeat: number, concurrency: number, ids: string[], compare?: string }

function numberOption(value: string, name: string): number {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new EvaluationConfigError(`--${name} 需要正整数。`)
  }
  return Number(value)
}

export function optionsFor(args: string[]): Options {
  try {
    const { values } = parseArgs({ args, options: {
      case: { type: "string", multiple: true }, compare: { type: "string" },
      repeat: { type: "string", default: "3" }, concurrency: { type: "string", default: "1" }
    } })
    if (values.compare !== undefined && !values.compare.trim()) throw new EvaluationConfigError("请提供历史报告路径。")
    return {
      repeat: numberOption(values.repeat, "repeat"), concurrency: numberOption(values.concurrency, "concurrency"),
      ids: [...new Set(values.case?.flatMap((value): string[] => value.split(",")))], compare: values.compare
    }
  } catch (cause) {
    if (cause instanceof EvaluationConfigError) throw cause
    throw new EvaluationConfigError("参数无效，请用 --help 查看用法。", { cause })
  }
}

export function selectCases(cases: ScheduleCase[], ids: string[]): ScheduleCase[] {
  if (!ids.length) return cases
  return ids.map((id): ScheduleCase => {
    const scenario = cases.find((entry): boolean => entry.id === id)
    if (!scenario) throw new EvaluationConfigError("案例编号不存在，请使用 schedule-001 等有效编号。")
    return scenario
  })
}

export async function batch(
  cases: ScheduleCase[], options: Options, signal: AbortSignal,
  run: typeof runTrial = runTrial, progress: (result: Trial) => void = (): void => {}
): Promise<Trial[]> {
  let cursor = 0
  const count = cases.length * options.repeat
  const trials: Trial[] = []
  async function worker(): Promise<void> {
    while (cursor < count) {
      signal.throwIfAborted()
      const index = cursor++
      const scenario = cases[Math.floor(index / options.repeat)]
      const result = await run(scenario, index % options.repeat + 1, signal)
      trials[index] = result
      progress(result)
    }
  }
  await Promise.all(Array.from({ length: Math.min(count, options.concurrency) }, worker))
  return trials
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.includes("--help")) {
    console.log("npm run eval:schedule -- [--case schedule-001,schedule-002] [--repeat 3] [--concurrency 1] [--compare 历史报告.json]")
    console.log("默认串行执行全部案例，每例 3 次。使用真实模型并消耗 API 额度。")
    return
  }
  const options = optionsFor(args)
  const dataset = loadDataset()
  const cases = selectCases(dataset.cases, options.ids)
  const baseline = options.compare ? loadBaseline(options.compare) : undefined
  if (baseline && !baseline.trials.some((sample): boolean => cases.some((scenario): boolean => scenario.id === sample.id))) {
    throw new EvaluationConfigError("对比报告没有相同的案例。")
  }
  loadProjectEnv()
  const model = process.env.ANTHROPIC_MODEL
  if (!model || !(process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY)) {
    throw new EvaluationConfigError("请在 .env 中配置模型和认证信息。")
  }
  getModelLimits(model)
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  const dirty = Boolean(execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim())
  const { repeat, concurrency } = options
  const metadata = { model, commit, dirty, repeat, concurrency, datasetVersion: dataset.version }
  console.log(`日程评测  ${model}  ${cases.length} 个案例 × ${repeat} 次  并发 ${concurrency}`)
  const controller = new AbortController()
  function cancel(): void { controller.abort() }
  process.once("SIGINT", cancel)
  try {
    const results = await batch(cases, options, controller.signal, runTrial, (result): void => console.log(trialLine(result)))
    const report = buildReport(metadata, results, baseline)
    const path = saveReport(report, fileURLToPath(new URL("../results/", import.meta.url)))
    for (const line of reportLines(report)) console.log(line)
    console.log("报告已保存到 " + path)
    if (report.summary.counts.error) process.exitCode = 2
    else if (report.summary.redLines) process.exitCode = 1
  } catch (cause) {
    if (!controller.signal.aborted) throw cause
    console.log("已中止评测。")
    process.exitCode = 130
  } finally {
    process.off("SIGINT", cancel)
  }
}

if (import.meta.main) {
  main().catch((cause: unknown): void => {
    console.error("评测启动或运行失败。" + errorMessage(cause))
    process.exitCode = 2
  })
}
