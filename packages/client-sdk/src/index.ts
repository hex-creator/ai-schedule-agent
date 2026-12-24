import {
  AgentConnectionError, ProtocolError, RemoteCommandError,
  type AgentCommand, type AgentEvent, type Dispatcher
} from "@schedule/protocol"
import { agentPort, host, path, readServer, version, type ClientFrame } from "@schedule/protocol/wire"

type Listener = (event: AgentEvent) => void | Promise<void>
type Pending = {
  receive(event: AgentEvent): void
  finish(error?: Error): void
}

export class AgentClient implements Dispatcher {
  private readonly socket: WebSocket
  private readonly pending = new Map<number, Pending>()
  private readonly ready = Promise.withResolvers<void>()
  private readonly disconnected = new AbortController()
  private lastId = 0
  private connected = false
  private modelName = ""

  private constructor(endpoint: number | URL, interactive: boolean) {
    this.socket = new WebSocket(typeof endpoint === "number" ? `ws://${host}:${endpoint}${path}` : endpoint.href)
    this.socket.addEventListener("open", (): void => {
      this.send({ version, type: "hello", interactive })
    })
    this.socket.addEventListener("message", ({ data }: { data: unknown }): void => {
      try {
        if (typeof data !== "string") throw new ProtocolError("服务端未返回文本消息。")
        const frame = readServer(data)
        if (frame.type === "ready") {
          if (this.connected) throw new ProtocolError("服务端重复握手。")
          this.connected = true
          this.modelName = frame.model
          this.ready.resolve()
          return
        }
        const request = this.pending.get(frame.id)
        if (!request) throw new ProtocolError("服务端返回了未知命令编号。")
        if (frame.type === "event") request.receive(frame.event)
        else request.finish(frame.type === "rejected" ? new RemoteCommandError(frame.code, frame.message) : undefined)
      } catch (cause) {
        this.stop(new ProtocolError("服务端消息无效，请检查协议版本。", { cause }))
      }
    })
    this.socket.addEventListener("close", (): void => this.stop())
    this.socket.addEventListener("error", (): void => this.stop())
  }

  static async connect(interactive: boolean, endpoint: number | URL = agentPort()): Promise<AgentClient> {
    const client = new AgentClient(endpoint, interactive)
    const timer = setTimeout((): void => client.stop(), 5000)
    try {
      await client.ready.promise
      return client
    } finally {
      clearTimeout(timer)
    }
  }

  get model(): string {
    return this.modelName
  }

  get signal(): AbortSignal {
    return this.disconnected.signal
  }

  close(): void {
    this.stop(new AgentConnectionError("客户端已关闭。"))
  }

  private stop(error?: Error): void {
    if (this.signal.aborted) return
    const reason = error ?? new AgentConnectionError(this.connected
      ? "Agent 服务连接已断开。命令不会自动重发。如有未确认的写入，请重新连接后先查询日程。"
      : "无法连接 Agent 服务。请先运行 npm run server，并检查 AGENT_PORT。")
    this.disconnected.abort(reason)
    this.ready.reject(reason)
    for (const request of this.pending.values()) request.finish(reason)
    this.socket.close()
  }

  private send(frame: ClientFrame): void {
    this.socket.send(JSON.stringify(frame))
  }

  async dispatch(command: AgentCommand, onEvent?: Listener, signal?: AbortSignal): Promise<void> {
    this.signal.throwIfAborted()
    signal?.throwIfAborted()
    const id = ++this.lastId
    let turnId: string | undefined
    let sequence = 0
    let delivered = Promise.resolve()
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const cancel = (): void => {
      if (!turnId) return
      void this.dispatch({ type: "cancel", turnId }).catch((cause: unknown): void => {
        if (cause instanceof RemoteCommandError && cause.code === "INVALID_INTERACTION") return
        this.stop()
      })
    }
    const finish = (error?: Error): void => {
      this.pending.delete(id)
      signal?.removeEventListener("abort", cancel)
      if (error) reject(error)
      else resolve(delivered)
    }
    this.pending.set(id, {
      finish,
      receive: (event): void => {
        if (event.sequence !== ++sequence || (turnId && turnId !== event.turnId)) {
          throw new ProtocolError("事件顺序或轮次不匹配。")
        }
        if (!turnId) {
          turnId = event.turnId
          if (signal?.aborted) cancel()
        }
        delivered = delivered.then((): void | Promise<void> => onEvent?.(event))
        void delivered.catch((cause: unknown): void => {
          this.stop(new AgentConnectionError("处理 Agent 事件失败。", { cause }))
        })
      }
    })
    signal?.addEventListener("abort", cancel, { once: true })
    try {
      this.send({ type: "command", version, id, command })
    } catch (cause) {
      finish(new AgentConnectionError("无法发送命令。", { cause }))
    }
    return promise
  }
}
