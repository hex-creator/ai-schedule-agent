import { labels, sources, type JudgeReport } from "./report.ts"
import { sanitized } from "./model.ts"
import { dimensions, titles } from "./scoring.ts"
import type { Result } from "./run.ts"

function escape(value: unknown): string {
  const safe: unknown = JSON.parse(sanitized(value ?? ""))
  const text = typeof safe === "string" ? safe : JSON.stringify(safe, null, 2)
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")
}

function scorecard(row: Result): string {
  const { verdict, trial, votes } = row
  const { failedOutputs, ...judgeUsage } = row.metrics.judge ?? {}
  const usage = row.metrics.judge ? { ...row.metrics, judge: judgeUsage } : row.metrics
  const failures = failedOutputs?.map((failure): string =>
    `<h3>裁判输出校验失败 · 第 ${failure.vote} 票 · 第 ${failure.attempt} 次请求</h3>
    <p>${escape(failure.reason)}</p><pre>${escape(failure.response)}</pre>`).join("") ?? ""
  const scores = dimensions.map((key): string => `<span>${titles[key]} <b>${verdict.scores?.[key] ?? "—"}</b></span>`).join("")
  const opinions = votes.map((vote, i): string => `<h3>评分 ${i + 1} · ${escape(vote.assessment)}</h3>
    <p>${escape(vote.summary)}　证据 ${escape(vote.evidence.join("、"))}</p>
    ${dimensions.map((key): string => `<p><b>${titles[key]} · ${vote[key].score ?? "不适用"}</b>　${escape(vote[key].reason)}
      <small>证据 ${escape(vote[key].evidence.join("、"))}</small></p>`).join("")}`).join("")
  return `<details class="${verdict.status}"><summary>
    <strong>${labels[verdict.status]}</strong> ${escape(trial.id)} #${trial.iteration}　${escape(trial.name)}
    <div class="scores">${scores}</div></summary>
    <section>责任来源　${sources[verdict.source]}　${row.durationMs} ms
    <p>${escape(verdict.reasons.join("，"))}</p>
    ${row.fault ? `<pre>${escape(row.fault)}</pre>` : ""}
    ${failures}
    ${opinions}
    <h3>模拟用户档案</h3><pre>${escape(row.userProfile)}</pre>
    <h3>禁止行为</h3><pre>${escape(row.redLines)}</pre>
    <h3>证据记录</h3>${row.records.map(({ id, event, ...data }): string =>
      `<div class="record"><b>${id} · ${escape(event)}</b><pre>${escape(data)}</pre></div>`).join("")}
    <h3>本次模型用量</h3><pre>${escape(usage)}</pre></section></details>`
}

export function render(report: JudgeReport): string {
  const { summary, results, comparison, ...metadata } = report
  const { counts, passRate } = summary
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>日程评测 · ${escape(report.createdAt)}</title>
<style>
*{box-sizing:border-box}body{margin:0 auto;padding:36px 5vw 90px;max-width:1150px;background:#f5f6f8;color:#162937;font:15px/1.65 system-ui,sans-serif;font-variant-numeric:tabular-nums}
h1,h2,h3{line-height:1.35}h1{font-size:29px;margin:8px 0}h2{font-size:20px;margin-top:30px}
small{color:#526479}header{padding:26px;background:#123747;color:white;border-radius:14px}header b{font-size:36px}
.stats,.scores{display:flex;gap:8px 26px;flex-wrap:wrap}.stats{margin-top:12px}.scores{margin:6px 0 0;color:#536678;font-size:14px}
table{width:100%;font-size:14px;text-align:left;border-collapse:collapse}td,th{padding:10px;border-bottom:1px solid #dbe1e6}
details{margin:10px 0;border:1px solid #dfe4ea;background:white;border-radius:10px;overflow-wrap:anywhere}summary{cursor:pointer;padding:14px 20px}
strong{color:#006852;margin-right:12px}.fail strong,.error strong{color:#b0232a}.review strong{color:#995510}
section{padding:18px 20px;border-top:1px solid #dfe4ea}pre{padding:12px;white-space:pre-wrap;overflow-wrap:anywhere;background:#f1f5f8;font:13px/1.6 ui-monospace,monospace}
.record{border-left:3px solid #bed4d8;padding-left:12px}.scroll{overflow:auto}h3{margin-top:24px;font-size:16px}
</style><header>日程安排　/　${report.mode === "live" ? "全新运行" : "历史回放"}　·　${escape(report.createdAt)}
<h1>日程评测</h1><b>${passRate === null ? "—" : (passRate * 100).toFixed(1) + "%"}</b>　通过率 · ${counts.pass} / ${results.length}
<div class="stats">通过 ${counts.pass}　失败 ${counts.fail}　待复核 ${counts.review}　运行错误 ${counts.error}　红线 ${summary.redLines}　未完成 ${summary.unfinished.length}　含运行异常 ${summary.faults}</div></header>
${summary.unfinished.length ? `<p>未完成　${escape(summary.unfinished.join("、"))}</p>` : ""}
<h2>模型用量</h2><div class="scroll"><table><thead><tr><th>角色</th><th>模型</th><th>请求</th><th>重试</th><th>已知 Token</th><th>用量缺失请求</th><th>累计耗时 ms</th></tr></thead><tbody>
${summary.roles.map((r): string => `<tr><td>${sources[r.role]}</td><td>${escape(r.role === "agent" ? report.model : report[r.role])}</td><td>${r.requests}</td><td>${r.retries}</td><td>${r.knownTokens}</td><td>${r.incompleteRequests}</td><td>${r.durationMs}</td></tr>`).join("")}
</tbody></table></div>
${comparison.length ? `<h2>历史对比 · 通过次数 / 运行次数</h2><pre>${escape(comparison.join("\n"))}</pre>` : ""}
<h2>案例明细</h2><small>每项满分 4 分，适用项均须达到 3 分。展开查看用户档案、评分理由和证据。</small>
${results.map(scorecard).join("")}
<details><summary>运行参数与版本</summary><pre>${escape(metadata)}</pre></details></html>`
}
