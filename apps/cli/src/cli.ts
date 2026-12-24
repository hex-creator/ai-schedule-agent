import { AgentClient } from "@schedule/client-sdk"
import { AgentError } from "@schedule/protocol"
import { agentPort } from "@schedule/protocol/wire"
import { pipe } from "./pipe.ts"

async function main(): Promise<void> {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== "dumb")
  const client = await AgentClient.connect(interactive, agentPort(process.env.AGENT_PORT))
  try {
    if (interactive) {
      const { runApp } = await import("./App.tsx")
      await runApp(client)
    } else await pipe(client, client.signal)
    client.signal.throwIfAborted()
  } finally {
    client.close()
  }
}

try {
  await main()
} catch (cause) {
  process.exitCode = 1
  console.error(cause instanceof AgentError ? cause.message : "客户端运行失败。")
}
