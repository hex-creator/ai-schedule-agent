import { lazy, memo, Suspense, useLayoutEffect, useRef, useState, type ReactElement } from "react"
import { Check, ChevronRight, Circle, ListChecks, LoaderCircle, ShieldCheck, Wrench } from "lucide-react"
import { respond, useChat, type Entry, type Prompt } from "./chat.ts"

const MarkdownAnswer = lazy((): Promise<typeof import("./MarkdownAnswer.tsx")> => import("./MarkdownAnswer.tsx"))

const toolNames: Record<string, string> = {
  create_schedule: "添加日程", update_schedule: "修改日程", query_schedules: "查询日程",
  delete_schedule: "删除日程", plan_and_execute: "执行计划"
}

function Interaction({ prompt, response }: { prompt: Prompt, response?: string }): ReactElement {
  const [choice, choose] = useState("")
  const [answer, edit] = useState("")
  const active = useChat((s): boolean => s.pending === prompt && s.status === "ready")
  const cancel = useRef<HTMLButtonElement>(null)
  useLayoutEffect((): void => {
    if (active) cancel.current?.focus({ preventScroll: true })
  }, [active])
  if (prompt.type === "approval.requested") {
    return <section className="card" aria-label="操作确认">
      <div className="flex items-center gap-2 font-semibold"><ShieldCheck size={20} className="text-teal-700" />需要你的确认</div>
      <pre className="original my-4">{prompt.preview}</pre>
      {active ? <div className="flex justify-end gap-2">
        <button ref={cancel} className="btn" onClick={(): void => { void respond(prompt, false) }}>取消</button>
        <button className={prompt.label.includes("删除") ? "btn destructive" : "btn primary"}
          onClick={(): void => { void respond(prompt, true) }}>{prompt.label}</button>
      </div> : <span className="muted">{response ?? "已失效"}</span>}
    </section>
  }
  if (!active) return <pre className="original">{prompt.question.question}</pre>
  const value = answer.trim() || choice
  return <section className="card">
    <fieldset className="grid gap-2">
      <legend className="font-semibold mb-4">{prompt.question.question}</legend>
      {prompt.question.options?.map((option, i): ReactElement =>
        <label key={i} className="option">
          <input type="radio" name={prompt.requestId} checked={choice === option}
            onChange={(): void => { choose(option); edit("") }} />{option}
        </label>)}
      <textarea aria-label="自由回答" rows={2} className="free" placeholder="输入你的回答…" value={answer}
        onChange={(e): void => { edit(e.target.value); choose("") }} />
    </fieldset>
    <div className="flex gap-2 justify-end mt-4">
      <button className="btn" onClick={(): void => { void respond(prompt) }}>跳过</button>
      <button className="btn primary" disabled={!value} onClick={(): void => { void respond(prompt, value) }}>回答</button>
    </div>
  </section>
}

function renderEntry({ entry }: { entry: Entry }): ReactElement {
  switch (entry.kind) {
    case "user": return <div className="bubble">{entry.text}</div>
    case "markdown": return <Suspense fallback={<pre className="original">{entry.text}</pre>}>
      <MarkdownAnswer text={entry.text} />
    </Suspense>
    case "plain": return <pre className="original">{entry.text}</pre>
    case "boundary": return <div className="boundary">{entry.text}</div>
    case "note": return <p className="muted">{entry.text}</p>
    case "error": return <p role="alert" className="text-red-700">{entry.text}</p>
    case "prompt": return <Interaction prompt={entry.prompt} response={entry.response} />
    case "tool": return <details className="tool">
      <summary><Wrench size={15} />{toolNames[entry.name] ?? entry.name}<ChevronRight size={15} /></summary>
      <div className="subtle mt-3">
        <strong>{entry.name} · 参数</strong><pre className="original">{JSON.stringify(entry.input, null, 2)}</pre>
        <strong>工具结果</strong><pre className="original">{entry.result}</pre>
      </div>
    </details>
    case "plan": return <section className="card">
      <h3 className="flex items-center gap-2 font-semibold mb-3"><ListChecks size={19} />{entry.goal}</h3>
      {entry.steps.map((step): ReactElement =>
        <div className="flex gap-2 py-1 text-sm items-start" key={step.id}>
          {step.state === "done" ? <Check size={17} className="text-teal-700" />
            : step.state === "running" && !entry.stopped ? <LoaderCircle size={16} className="animate-spin" /> : <Circle size={14} />}
          {step.result ? <details><summary>{step.description}</summary><pre className="original">{step.result}</pre></details> : step.description}
        </div>)}
    </section>
  }
}

export const ConversationEntry = memo(renderEntry)
