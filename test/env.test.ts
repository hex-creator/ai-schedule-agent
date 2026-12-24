import assert from "node:assert/strict"
import { mkdtempDisposableSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { loadProjectEnv } from "../packages/agent-core/src/env.ts"
import { ConfigurationError } from "../packages/agent-core/src/errors.ts"

test("项目配置覆盖同名变量，切换认证方式时清除旧凭据，不修改其他变量", (t): void => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "agent-env-"))
  const file = pathToFileURL(join(dir.path, ".env"))
  t.mock.property(process, "env", {
    ANTHROPIC_BASE_URL: "https://old.invalid", ANTHROPIC_MODEL: "old", ANTHROPIC_AUTH_TOKEN: "old", NODE_ENV: "test"
  })
  loadProjectEnv(file)
  assert.equal(process.env.ANTHROPIC_AUTH_TOKEN, "old")
  writeFileSync(file, `ANTHROPIC_BASE_URL=https://new.invalid
ANTHROPIC_MODEL=gpt-6-sol
ANTHROPIC_API_KEY='demo#key'
NODE_ENV=production`)
  loadProjectEnv(file)
  assert.deepEqual({ ...process.env }, {
    ANTHROPIC_BASE_URL: "https://new.invalid", ANTHROPIC_MODEL: "gpt-6-sol", ANTHROPIC_API_KEY: "demo#key", NODE_ENV: "test"
  })
  writeFileSync(file, "ANTHROPIC_AUTH_TOKEN=demo\nANTHROPIC_API_KEY=\n")
  loadProjectEnv(file)
  assert.equal(process.env.ANTHROPIC_AUTH_TOKEN, "demo")
  assert.equal(process.env.ANTHROPIC_API_KEY, undefined)
  assert.throws((): void => loadProjectEnv(pathToFileURL(dir.path)), ConfigurationError)
})
