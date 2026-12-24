import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { agentPort, host, path } from "@schedule/protocol/wire"

const proxy = {
  [`^${path}$`]: { target: `ws://${host}:${agentPort(process.env.AGENT_PORT)}`, ws: true }
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: "0.0.0.0",
    port: 5173,
    strictPort: true,
    proxy,
    fs: { allow: [".", "../../packages/client-sdk", "../../packages/protocol", "../../node_modules"] }
  },
  preview: { host: "0.0.0.0", proxy }
})
