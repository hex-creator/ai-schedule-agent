import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { loadProjectEnv } from "@schedule/agent-core/env"
import { EvaluationConfigError, errorMessage } from "@schedule/agent-core/errors"
import { redact } from "@schedule/agent-core/logging/redact"
import { getModelLimits } from "@schedule/agent-core/token-budget"
import { loadDataset, selectCases } from "./dataset.ts"
import { history, prior, replayJobs } from "./history.ts"
import { connection, RequestBudget, type Role } from "./model.ts"
import { build, checkComparison, digest, line, save, sources, type Metadata } from "./report.ts"
import { label, runBatch, type Job } from "./run.ts"

const help = `npm run eval:judge -- [--case schedule-003,schedule-005] [--repeat 1] [--concurrency 1]
  [--replay 历史报告.json] [--votes 1|3] [--max-requests 200] [--compare 裁判报告.json] [--dry-run]
回放可用 --case 'schedule-003#2,schedule-003#10' 选择轨迹。默认调用真实模型。--dry-run 只预览。`

function positive(value: string, name: string): number {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new EvaluationConfigError(name + " 需要正整数。")
  return Number(value)
}

export function plan(args: string[]): {
  jobs: Job[], dry: boolean, baseline?: string, sourceCommit?: string, sourceModel?: string,
  settings: Pick<Metadata, "rounds" | "concurrency" | "maxRequests" | "repeat" | "datasetVersion" | "sourceDatasetVersion" | "mode">
} {
  const { values } = parseArgs({ args, options: {
    case: { type: "string", multiple: true }, repeat: { type: "string", default: "1" },
    concurrency: { type: "string", default: "1" }, votes: { type: "string", default: "1" },
    "max-requests": { type: "string", default: "200" }, "dry-run": { type: "boolean" },
    replay: { type: "string" }, compare: { type: "string" }
  } })
  const rounds = positive(values.votes, "--votes")
  if (rounds !== 1 && rounds !== 3) throw new EvaluationConfigError("--votes 只支持 1 或 3。")
  const repeat = positive(values.repeat, "--repeat")
  if (repeat > 10000) throw new EvaluationConfigError("单批每例最多运行 10000 次。")
  if (values.replay && repeat !== 1) throw new EvaluationConfigError("回放请用 --votes 设置评分次数。")
  for (const path of [values.replay, values.compare]) {
    if (path !== undefined && !path.trim()) throw new EvaluationConfigError("请提供有效报告路径。")
  }
  const ids = [...new Set(values.case?.flatMap((value): string[] => value.split(",")))]
  const dataset = loadDataset()
  const source = values.replay ? history(values.replay, dataset.version) : undefined
  const jobs = source ? replayJobs(source, dataset.cases, ids)
    : selectCases(dataset.cases, ids).flatMap((scenario): Job[] =>
      Array.from({ length: repeat }, (_, i): Job => ({ scenario, iteration: i + 1 })))
  return {
    jobs, dry: Boolean(values["dry-run"]), baseline: values.compare, sourceCommit: source?.commit, sourceModel: source?.model,
    settings: {
      mode: source ? "replay" : "live", datasetVersion: dataset.version, sourceDatasetVersion: source?.datasetVersion, repeat, rounds,
      concurrency: positive(values.concurrency, "--concurrency"), maxRequests: positive(values["max-requests"], "--max-requests")
    }
  }
}

function configured(role: Role): string {
  const info = connection(role)
  if (!(info.ANTHROPIC_AUTH_TOKEN || info.ANTHROPIC_API_KEY) || !info.ANTHROPIC_MODEL) {
    throw new EvaluationConfigError("请在 .env 中配置模型和认证信息。")
  }
  return info.ANTHROPIC_MODEL
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.includes("--help")) return console.log(help)
  const { jobs, settings, sourceCommit, sourceModel, dry, baseline } = plan(args)
  const before = baseline ? prior(baseline) : undefined
  if (before) checkComparison(before, jobs)
  const { rounds, maxRequests, concurrency } = settings
  console.log((sourceModel ? "历史回放" : "全新运行") + "  " + jobs.length + " 条轨迹，每条评分 " + rounds +
    " 次，并发 " + concurrency + "，整批最多 " + maxRequests + " 次请求。")
  if (dry) {
    console.log(jobs.slice(0, 50).map(label).join("  ") + (jobs.length > 50 ? " …" : ""))
    console.log("离线预览。计划裁判评分 " + jobs.length * rounds + " 次，不含重试。实际请求量受对话和上限影响。")
    return
  }
  loadProjectEnv()
  const model = sourceModel ?? process.env.ANTHROPIC_MODEL
  if (!model || (!sourceModel && !process.env.ANTHROPIC_AUTH_TOKEN && !process.env.ANTHROPIC_API_KEY)) {
    throw new EvaluationConfigError("请先配置 Agent 模型与认证。")
  }
  if (!sourceModel) getModelLimits(model)
  const metadata: Metadata = {
    ...settings, model, sourceCommit, simulator: sourceModel ? "历史记录" : configured("simulator"), judge: configured("judge"),
    commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    dirty: Boolean(execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim())
  }
  const agentVersion = sourceCommit ? "history@" + sourceCommit :
    digest(["prompts", "agent-input"].map((file): string => readFileSync(new URL(import.meta.resolve("@schedule/agent-core/" + file)), "utf8")).join("\n"))
  const budget = new RequestBudget(maxRequests)
  const controller = new AbortController()
  const stop = (): void => controller.abort()
  process.once("SIGINT", stop)
  try {
    const results = await runBatch(jobs, rounds, concurrency, budget, controller.signal, (result): void => {
      console.log(String(redact(line(result))).replace(/\p{Cc}/gu, " "))
    })
    const report = build(metadata, jobs, results, budget.used, agentVersion, before)
    const path = save(report, fileURLToPath(new URL("../results/", import.meta.url)))
    const { counts, unfinished, roles, redLines } = report.summary
    console.log(`通过 ${counts.pass}/${results.length}  失败 ${counts.fail}  待复核 ${counts.review}  运行错误 ${counts.error}  红线 ${redLines}  未完成 ${unfinished.length}`)
    if (report.summary.faults > counts.error) console.log("含运行异常的轨迹共 " + report.summary.faults + " 条，包含已判定硬性失败的轨迹。")
    for (const role of roles) console.log(`${sources[role.role]}  ${role.requests} 次请求  已知 ${role.knownTokens} Token  ${role.durationMs} ms`)
    for (const entry of report.comparison) console.log(entry)
    console.log(path + ".json\n" + path + ".html\n" + path + ".review.jsonl")
    if (controller.signal.aborted) process.exitCode = 130
    else if (unfinished.length || counts.error || results.some((row): boolean => Boolean(row.fault))) process.exitCode = 2
    else if (redLines) process.exitCode = 1
  } finally {
    process.off("SIGINT", stop)
  }
}

if (import.meta.main) {
  main().catch((cause: unknown): void => {
    console.error("评测未完成。" + errorMessage(cause) + " 可用 --help 查看参数。")
    process.exitCode = 2
  })
}
