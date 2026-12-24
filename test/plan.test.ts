import { planAndExecuteTool, validatePlanGoal } from "../packages/agent-core/src/tools/plan-and-execute.ts"
import assert from "node:assert/strict"
import { test } from "node:test"
import { maxTasks, parsePlan, planTool, type Plan } from "../packages/agent-core/src/plan.ts"
import { PlanValidationError } from "../packages/agent-core/src/errors.ts"
import { plannerPrompt } from "../packages/agent-core/src/prompts.ts"
import { queryTool } from "../packages/agent-core/src/tools/schedules.ts"

const query = {
  id: "read", type: "tool", description: "查询日程", tool: "query_schedules", input: {}, dependsOn: []
}
const analyze = {
  id: "analyze", type: "llm", description: "汇总", instruction: "汇总日程", dependsOn: ["read"]
}

test("计划可以先列出分析任务，再列出前置查询", (): void => {
  const plan = { goal: "解读日程", tasks: [analyze, query] }
  assert.deepEqual(parsePlan(plan), plan)
})

test("规划提示词的查询示例可通过计划校验，工具说明包含注册名", (): void => {
  assert.ok(planTool.description.includes(queryTool.name))
  const example = plannerPrompt.match(/\{"id":.*\}/)?.[0]
  assert.ok(example)
  const task: unknown = JSON.parse(example)
  const plan = parsePlan({ goal: "查询示例", tasks: [task] })
  assert.equal(plan.tasks[0].type, "tool")
})

test("查询工具名缺失或无效时，只提示对应任务的工具名错误", (): void => {
  for (const tool of [undefined, "querySchedules", "create_plan", 1]) {
    const tasks = [query, { ...query, id: "second", tool }]
    assert.throws((): Plan => parsePlan({ goal: "查询", tasks }), (error: unknown): boolean => {
      assert.ok(error instanceof PlanValidationError)
      assert.match(error.message, /第 2 个任务的 tool/)
      assert.ok(error.message.includes(queryTool.name))
      assert.doesNotMatch(error.message, /instruction|oneOf/)
      return true
    })
  }
})

test("拒绝空计划、过多任务、非法工具、非法参数和额外字段", (): void => {
  for (const tasks of [
    [],
    Array.from({ length: maxTasks + 1 }, (_, id): typeof query => ({ ...query, id: String(id) })),
    [{ ...query, tool: "create_plan" }],
    [{ ...query, input: { id: 0 } }],
    [{ ...query, status: "completed" }],
    [{ ...query, dependsOn: ["read", "read"] }],
    [query, { ...analyze, instruction: " " }]
  ]) {
    assert.throws((): Plan => parsePlan({ goal: "查询", tasks }), PlanValidationError)
  }
})

test("拒绝重复 ID、无依据的分析、未知依赖、自依赖和循环依赖", (): void => {
  const check = (tasks: unknown[]): Plan => parsePlan({ goal: "测试", tasks })
  assert.throws((): Plan => check([query, query]), /重复/)
  assert.throws((): Plan => check([{ ...analyze, dependsOn: [] }]), /需要依赖/)
  assert.throws((): Plan => check([analyze]), /不存在/)
  assert.throws((): Plan => check([{ ...query, dependsOn: ["read"] }]), /循环依赖/)
  assert.throws((): Plan => check([analyze, { ...query, dependsOn: ["analyze"] }]), /循环依赖/)
})

test("计划入口只接收非空目标，拒绝直接传入任务和额外参数", (): void => {
  assert.equal(planAndExecuteTool.strict, true)
  assert.equal(planAndExecuteTool.name, "plan_and_execute")
  assert.ok(validatePlanGoal({ goal: "依次查询第 1、2 条" }))
  for (const invalid of [null, {}, { goal: " " }, { goal: 1 }, { goal: "查询", tasks: [] }]) {
    assert.equal(validatePlanGoal(invalid), false)
  }
})
