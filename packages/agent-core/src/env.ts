import { readFileSync } from "node:fs"
import { parseEnv } from "node:util"
import { ConfigurationError } from "./errors.ts"

const keys = ["ANTHROPIC", "SIMULATOR", "JUDGE"].flatMap((role): string[] =>
  ["MODEL", "BASE_URL", "AUTH_TOKEN", "API_KEY"].map((key): string => role + "_" + key)
)

export function loadProjectEnv(file: URL = new URL("../../../.env", import.meta.url)): void {
  let config: Record<string, string | undefined>
  try {
    config = parseEnv(readFileSync(file, "utf8"))
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return
    throw new ConfigurationError("无法读取项目的 .env 文件，请检查文件格式和读取权限。", { cause })
  }
  for (const key of keys) {
    const value = config[key]
    if (value) process.env[key] = value
    else delete process.env[key]
  }
}
