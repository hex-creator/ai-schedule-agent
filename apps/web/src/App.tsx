import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react"
import { ArrowDown, ArrowUp, CircleHelp, Combine, Cpu, LoaderCircle, PanelLeft, Plus, RotateCw, Square } from "lucide-react"
import { commands as webCommands, connect, run, showCommandHelp, stop, useChat } from "./chat.ts"
import { ConversationEntry } from "./Conversation.tsx"

const commands = webCommands.map((command): typeof webCommands[number] & { icon: typeof Combine } => ({
  ...command,
  icon: command.action === "compact" ? Combine : command.action === "clear" ? Plus : CircleHelp
}))

type Command = typeof commands[number]

function Composer({ centered, reset }: { centered: boolean, reset(): void }): ReactElement {
  const { busy, draft, model, status, usage } = useChat()
  const input = useRef<HTMLTextAreaElement>(null)
  const [selected, select] = useState(0)
  const [visible, show] = useState(false)
  const ready = status === "ready" && !busy
  const query = draft.toLowerCase()
  const matches = query.startsWith("/") ? commands.filter((item): boolean => item.name.startsWith(query)) : []
  const open = visible && matches.length > 0 && ready
  const current = matches[selected] ?? matches[0]
  const execute = (command: Command): void => {
    if (!ready) return
    show(false)
    useChat.setState({ draft: "", error: "" })
    if (command.action === "clear") reset()
    else if (command.action === "compact") void run("compact")
    else if (command.action === "help") showCommandHelp()
  }
  const send = (): void => {
    if (!ready || !draft.trim()) return
    const command = open ? current : commands.find((item): boolean => item.name === query.trim())
    if (command) execute(command)
    else if (/^\/[a-z]+$/i.test(query.trim())) useChat.setState({ error: "未知命令。输入 /help 查看可用命令。" })
    else void run("chat")
  }
  useLayoutEffect((): void => {
    const box = input.current
    if (!box) return
    box.style.height = "auto"
    box.style.height = box.scrollHeight + "px"
  }, [draft, centered])
  return <div className="composer relative">
    {open && <div id="commands" role="listbox" aria-label="对话命令"
      className="absolute bottom-full left-0 z-10 mb-2 w-full rounded-2xl border border-slate-200 bg-white p-1.5 shadow-lg">
      {matches.map((command, index): ReactElement => <button type="button" role="option" key={command.name}
        id={`command-${index}`} aria-selected={current === command} tabIndex={-1}
        className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm aria-selected:bg-cyan-50 aria-selected:text-cyan-800"
        onMouseEnter={(): void => select(index)} onMouseDown={(e): void => e.preventDefault()}
        onClick={(): void => execute(command)}>
        <command.icon size={16} /><span className="w-20 text-left font-mono">{command.name}</span><span className="text-left">{command.description}</span>
      </button>)}
    </div>}
    <textarea ref={input} aria-label="消息" rows={centered ? 2 : 1} value={draft}
      placeholder={busy ? "可提前输入下一条消息…" : "输入日程需求，或输入 / 查看命令…"}
      aria-autocomplete="list" aria-controls={open ? "commands" : undefined}
      aria-activedescendant={open ? `command-${selected}` : undefined}
      onFocus={(): void => show(true)} onBlur={(): void => show(false)}
      onChange={(e): void => {
        select(0)
        show(true)
        useChat.setState({ draft: e.target.value })
      }}
      onKeyDown={(e): void => {
        if (e.nativeEvent.isComposing || e.keyCode === 229 || e.shiftKey) return
        if (open && current) {
          if (e.key === "Escape") {
            e.preventDefault()
            show(false)
            return
          }
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault()
            select((selected + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length)
            return
          }
          if (e.key === "Tab" && draft !== current.name) {
            e.preventDefault()
            useChat.setState({ draft: current.name })
            select(0)
            return
          }
        }
        if (e.key !== "Enter") return
        e.preventDefault()
        send()
      }} />
    <div className="flex items-center gap-2 justify-between">
      <span className="model"><Cpu size={15} /><span className="truncate">{model || "日程助手"}</span>
        <span className="shrink-0 tabular-nums">· 上下文 {Number((usage * 100).toFixed(2))}%</span>
      </span>
      <button aria-label={busy ? "停止" : "发送"} title={busy ? "停止" : "发送 · Enter"} className="send"
        disabled={!busy && (status !== "ready" || !draft.trim())} onMouseDown={(e): void => e.preventDefault()} onClick={busy ? stop : send}>
        {busy ? <Square fill="currentColor" size={14} /> : <ArrowUp size={21} strokeWidth={2.3} />}
      </button>
    </div>
  </div>
}

function Sidebar({ hide, reset }: { hide(): void, reset(): void }): ReactElement {
  const { status, busy } = useChat()
  const online = status === "ready"
  return <aside className="side">
    <div className="flex justify-between items-center px-1">
      <div className="flex items-center gap-2 font-semibold"><img src="/plane.svg" width={29} alt="" />日程助手</div>
      <button className="icon" aria-label="收起侧栏" onClick={hide}><PanelLeft size={18} /></button>
    </div>
    <button className="new" disabled={busy || !online} onClick={reset}><Plus size={19} />新对话</button>
    <div className="mt-auto">
      <div className="connection">
        <span className={'dot ' + status} />
        {online ? "服务已连接" : status === "connecting" ? "正在连接" : "服务已断开"}
        {status === "offline" && <button className="ml-auto icon" aria-label="重新连接服务" onClick={(): void => { void connect() }}><RotateCw size={16} /></button>}
      </div>
    </div>
  </aside>
}

export function App(): ReactElement {
  const { entries, status, error, waiting, pending, draft } = useChat()
  const [collapsed, collapse] = useState(false)
  const [drawer, show] = useState(false)
  const [above, setAbove] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const thread = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const centered = entries.length === 0
  const down = (): void => {
    const el = scroll.current
    if (el) el.scrollTop = el.scrollHeight
    follow.current = true
    setAbove(false)
  }
  useLayoutEffect((): void => {
    if (follow.current || entries.at(-1)?.kind === "user" || centered) down()
  }, [entries, waiting, centered, draft])
  useEffect((): (() => void) | undefined => {
    if (!thread.current) return
    const observer = new ResizeObserver((): void => {
      if (follow.current) down()
    })
    observer.observe(thread.current)
    return (): void => observer.disconnect()
  }, [centered])
  useEffect((): (() => void) => {
    const escape = (e: KeyboardEvent): void => {
      if (e.key !== "Escape" || e.isComposing || dialog.current?.open) return
      if (drawer) show(false)
    }
    window.addEventListener("keydown", escape)
    return (): void => window.removeEventListener("keydown", escape)
  }, [drawer])
  const reset = (): void => {
    show(false)
    if (entries.length || draft) dialog.current?.showModal()
    else void run("clear")
  }
  return <div className={`shell ${collapsed ? "collapsed" : ""} ${drawer ? "drawer" : ""}`}>
    {drawer && <button className="shade" aria-label="关闭导航" onClick={(): void => show(false)} />}
    <Sidebar hide={(): void => {
      if (window.matchMedia("(max-width: 767px)").matches) show(false)
      else collapse(true)
    }} reset={reset} />
    <main>
      <div className="mobilebar">
        <button className="icon" aria-label="展开侧栏" onClick={(): void => {
          if (window.matchMedia("(max-width: 767px)").matches) show(true)
          else collapse(false)
        }}><PanelLeft size={20} /></button>
        <span className="md:hidden text-sm font-semibold">日程助手</span>
      </div>
      {!centered && <div ref={scroll} className="messages" onScroll={(e): void => {
        const el = e.currentTarget
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 36
        setAbove(!follow.current)
      }}>
        <div ref={thread} className="rail thread">
          {entries.map((entry, i): ReactElement => <ConversationEntry key={i} entry={entry} />)}
          {waiting && <div role="status" className="flex gap-2 items-center muted"><LoaderCircle className="animate-spin" size={16} />{waiting}</div>}
        </div>
      </div>}
      <div className={centered ? "rail welcome" : "rail dock"}>
        {centered && <h1><img src="/plane.svg" width={45} alt="" />今天有什么安排？</h1>}
        {!centered && above && <button className="jump" onClick={down}><ArrowDown size={16} />{pending ? "查看待处理操作" : "回到底部"}</button>}
        {error && <div role="alert" className="notice">{error}
          {status === "offline" && <button className="font-semibold shrink-0" onClick={(): void => { void connect() }}>重新连接</button>}
        </div>}
        <Composer centered={centered} reset={reset} />
      </div>
    </main>
    <dialog ref={dialog} className="card" aria-labelledby="clear-title">
      <h2 className="text-lg font-semibold" id="clear-title">开始新对话？</h2>
      <p className="muted my-4">当前对话将被清空。已保存的日程仍可查询。</p>
      <div className="flex justify-end gap-2">
        <button className="btn" onClick={(): void => dialog.current?.close()}>取消</button>
        <button className="btn primary" disabled={status !== "ready"} onClick={(): void => {
          dialog.current?.close()
          void run("clear")
        }}>开始新对话</button>
      </div>
    </dialog>
  </div>
}
