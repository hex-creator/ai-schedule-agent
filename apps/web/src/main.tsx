import { createRoot } from "react-dom/client"
import { App } from "./App.tsx"
import { connect, disconnect } from "./chat.ts"
import "./styles.css"

const root = document.getElementById("root")
if (root) {
  createRoot(root).render(<App />)
  void connect()
  window.addEventListener("pagehide", disconnect)
  window.addEventListener("pageshow", (event): void => {
    if (event.persisted) void connect()
  })
}
