import Fastify, { type FastifyInstance } from "fastify"
import websocket from "@fastify/websocket"
import { loadProjectEnv } from "@schedule/agent-core"
import { AgentError } from "@schedule/protocol"
import { agentPort, host, path } from "@schedule/protocol/wire"
import { attach } from "./connection.ts"

export async function createServer(): Promise<FastifyInstance> {
  const server = Fastify()
  const jobs = new Set<Promise<void>>()
  await server.register(websocket, { options: { maxPayload: 4 * 1024 * 1024, perMessageDeflate: false } })
  server.get(path, { websocket: true }, (socket): void => attach(socket, jobs))
  server.addHook("onClose", async (): Promise<void> => {
    await Promise.allSettled(jobs)
  })
  return server
}

async function main(): Promise<void> {
  loadProjectEnv()
  const port = agentPort(process.env.AGENT_PORT)
  const server = await createServer()
  await server.listen({ host, port })
  console.log(`Agent 服务已启动 ws://${host}:${port}${path}`)
  console.log("仅供本地开发。未启用身份验证或网页来源限制，能连接的网页和程序均可使用模型和操作日程。")
  let stopping = false
  function stop(): void {
    if (stopping) return
    stopping = true
    for (const socket of server.websocketServer.clients) socket.terminate()
    void server.close().catch((): void => {
      process.exitCode = 1
      console.error("关闭 Agent 服务失败。")
    })
  }
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
}

if (import.meta.main) {
  try {
    await main()
  } catch (cause) {
    process.exitCode = 1
    if (cause instanceof AgentError) console.error(cause.message)
    else if (cause instanceof Error && "code" in cause && cause.code === "EADDRINUSE") {
      console.error("Agent 服务端口已被占用。请检查现有服务或设置 AGENT_PORT。")
    } else console.error("Agent 服务启动失败。请检查配置和端口。")
  }
}
