import type { Approval } from "./executor.ts"

type Action = "添加" | "修改" | "删除"
type Pending = { action: Action, operation: Approval }

export class PendingApprovals {
  private readonly queue: Pending[] = []

  get preview(): string | undefined {
    const first = this.queue[0]
    if (!first) return
    return first.operation.preview + `\n请单独回复“确认${first.action}”或“取消${first.action}”。`
  }

  defer(action: Action, operation: Approval): string {
    this.queue.push({ action, operation })
    return `已加入待确认队列，尚未${action}。程序会逐条显示确认提示。`
  }

  clear(): void {
    for (const entry of this.queue) entry.operation.dispose?.()
    this.queue.length = 0
  }

  consume(content: string): string | undefined {
    const text = content.trim()
    const first = this.queue[0]
    if (!first) {
      if (/^(确认|取消)(删除|添加|修改)$/.test(text)) return "没有待确认的操作。"
      return
    }
    const { action, operation } = first
    const cancel = [`取消${action}`, "取消", "不要", `不${action}`, "否"].includes(text)
    if (!cancel && text !== `确认${action}` && text !== operation.label) {
      if (/^(确认|取消|仍然)(删除|添加|修改)$/.test(text)) return "操作不匹配。\n" + this.preview
      this.clear()
      return
    }
    this.queue.shift()
    try {
      const result = cancel ? operation.cancelMessage : operation.execute()
      if (typeof result !== "string") {
        this.queue.unshift({ action, operation: result })
        return "冲突日程已变化。\n" + this.preview
      }
      return this.preview ? result + "\n" + this.preview : result
    } finally {
      operation.dispose?.()
    }
  }
}
