import { WebSocket } from "ws"
import { AgentSession } from "@schedule/agent-core"
import { AgentError, type AgentCommand } from "@schedule/protocol"
import { readClient, version, type ServerFrame } from "@schedule/protocol/wire"

export function attach(socket: WebSocket, jobs: Set<Promise<void>>): void {
  let session: AgentSession | undefined
  let lastId = 0
  let alive = true
  let closed = false
  const heartbeat = setInterval((): void => {
    if (!alive || socket.readyState !== WebSocket.OPEN) return disconnect()
    alive = false
    socket.ping()
  }, 5000).unref()

  function disconnect(): void {
    if (closed) return
    closed = true
    clearInterval(heartbeat)
    session?.close()
    if (socket.readyState !== WebSocket.CLOSED) socket.terminate()
  }

  function send(frame: ServerFrame): void {
    if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 8 * 1024 * 1024) return disconnect()
    socket.send(JSON.stringify(frame), (error): void => {
      if (error) disconnect()
    })
  }

  async function execute(agent: AgentSession, id: number, command: AgentCommand): Promise<void> {
    let cancelled = false
    try {
      await agent.dispatch(command, (event): void => {
        if (event.type === "turn.cancelled") cancelled = true
        send({ type: "event", version, id, event })
      })
      send({ type: "ack", version, id })
    } catch (cause) {
      const code = cancelled ? "ABORTED" : cause instanceof AgentError ? cause.code : "UNEXPECTED_ERROR"
      const message = cancelled ? "已中止本轮。" : cause instanceof AgentError ? cause.message : "执行命令失败。"
      send({ type: "rejected", version, id, code, message })
    }
  }

  socket.on("pong", (): void => { alive = true })
  socket.once("close", disconnect)
  socket.on("error", disconnect)
  socket.on("message", (data, binary): void => {
    if (closed || socket.readyState !== WebSocket.OPEN) return
    try {
      if (binary || !Buffer.isBuffer(data)) return socket.close(1003, "JSON text required")
      const frame = readClient(data.toString("utf8"))
      if (frame.type === "hello") {
        if (session) return socket.close(1008, "Already initialized")
        session = new AgentSession({ interactive: frame.interactive, debugPlan: process.env.DEBUG_PLAN === "1" })
        send({ type: "ready", version, model: process.env.ANTHROPIC_MODEL || "模型未配置" })
        return
      }
      if (!session) return socket.close(1008, "Handshake required")
      const { id, command } = frame
      if (id <= lastId) {
        return send({ type: "rejected", version, id, code: "DUPLICATE_COMMAND", message: "命令编号重复或过期。" })
      }
      lastId = id
      const job = execute(session, id, command).catch(disconnect)
      jobs.add(job)
      void job.finally((): void => { jobs.delete(job) })
    } catch {
      session?.close()
      socket.close(1008, "Invalid protocol frame")
    }
  })
}
