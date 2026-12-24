import assert from "node:assert/strict"
import { globSync, readFileSync } from "node:fs"
import { dirname, resolve, sep } from "node:path"
import { test } from "node:test"
import ts from "typescript"

const protocol = "@schedule/protocol"
const core = "@schedule/agent-core"

test("工作区不跨目录导入源码，CLI 通过 SDK 访问服务，协议只依赖 Ajv", (): void => {
  for (const folder of ["packages/protocol", "packages/agent-core", "apps/cli", "apps/web", "apps/server", "packages/client-sdk", "eval"]) {
    const files = globSync(folder + "/**/*.{ts,tsx}", { exclude: ["**/node_modules/**"] })
    assert.ok(files.length)
    for (const file of files) {
      const source = readFileSync(file, "utf8")
      for (const { fileName: name } of ts.preProcessFile(source).importedFiles) {
        const context = file + " → " + name
        if (name.startsWith(".")) {
          assert.ok(resolve(dirname(file), name).startsWith(resolve(folder) + sep), context)
          continue
        }
        if (folder === "packages/protocol") assert.equal(name, "ajv", context)
        if (folder === "packages/agent-core") {
          assert.ok(!name.startsWith("@schedule/") || name === protocol, context)
          assert.doesNotMatch(name, /^(node:)?(readline|tty)(\/|$)/, context)
        }
        if ((folder === "apps/cli" || folder === "apps/web") && name.startsWith("@schedule/")) {
          assert.ok([protocol, protocol + "/wire", "@schedule/client-sdk"].includes(name), context)
        }
        if (folder === "packages/client-sdk" && name.startsWith("@schedule/")) {
          assert.ok([protocol, protocol + "/wire"].includes(name), context)
        }
        if (folder === "apps/server" && name.startsWith("@schedule/")) {
          assert.ok([protocol, protocol + "/wire", core].includes(name), context)
        }
        if (folder === "eval") assert.ok(!name.startsWith("@schedule/cli"), context)
      }
      if (folder === "packages/agent-core") assert.doesNotMatch(source, /process\.(stdin|stdout)|console\.(log|error)\(/, file)
    }
  }
})

test("CLI 使用客户端，服务端与两套安排日程评测复用会话实现", (): void => {
  assert.match(readFileSync("apps/cli/src/cli.ts", "utf8"), /AgentClient.connect\(/)
  for (const file of ["apps/server/src/connection.ts", "eval/session.ts"]) {
    const source = readFileSync(file, "utf8")
    assert.match(source, /new AgentSession\(/)
    assert.doesNotMatch(source, /new ContextManager\(|\breply\(/)
  }
  for (const file of ["eval/schedule/trial.ts", "eval/judge/trial.ts"]) {
    assert.match(readFileSync(file, "utf8"), /\bEvaluationSession\b/)
  }
})
