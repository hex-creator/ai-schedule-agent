import { fields, type ScheduleCase, type Field } from "./dataset.ts"

export type Decision =
  | { kind: "answer", text: string }
  | { kind: "cancel" }
  | { kind: "fail" | "review", reason: string }

const labels: Record<Field, string> = {
  date: "日期", location: "地点", people: "人物", purpose: "事由"
}
const prompt = /[?？]|请|缺少|还缺|尚缺|需要补|待补|能否|可以提供|告诉我|确认一下|补充|几号|哪天|何时|谁|什么|哪里/
const patterns: Record<Field, RegExp> = {
  date: /日期|几号|哪一天|哪天|时间|何时|什么时候/,
  location: /地点|地址|场地|位置|哪里|在哪|何处|哪儿/,
  people: /人物|谁|哪些人|参加者|参与者|人员|参加人|参与人|同伴|对象/,
  purpose: /事由|目的|事项|什么事|做什么|干什么|活动内容|主题/
}

export function looksLikeQuestion(text: string): boolean {
  return prompt.test(text)
}

function questionFieldsText(text: string): string {
  return text.replace(/[（(]\s*(?:例如|比如|如(?!果|有|是|需)|示例)[^()（）]*[）)]/g, "")
    .replace(/(?:例如|比如|示例)[：:]?[^。；！\n？?]*?(?=[。；！\n？?]|[，,](?:请|还需|另外)|$)/g, "")
}

function withoutRecap(part: string): string {
  const start = part.search(/请|还需|需要补|还缺|缺少|尚缺|待补|还差|只差|能否|需要您|想问|麻烦/)
  if (start <= 0) return part
  const prefix = part.slice(0, start)
  const recap = /已记录|已知|已填|已暂存|已提供|已确认|您提到/
  if (!recap.test(prefix) || looksLikeQuestion(prefix)) return part
  const clauseStart = Math.max(prefix.lastIndexOf("，"), prefix.lastIndexOf(",")) + 1
  return part.slice(recap.test(prefix.slice(clauseStart)) ? start : clauseStart)
}

function requested(text: string): Set<Field> {
  const found = new Set<Field>()
  const question = questionFieldsText(text)
  const parts = question.split(/[。；！\n]/).map((part): string => part.trim()).filter(Boolean)
  const hasPrompt = parts.some(looksLikeQuestion)
  for (const part of parts) {
    if (hasPrompt && !looksLikeQuestion(part) && !/^[-•\d]/.test(part)) continue
    const segment = withoutRecap(part)
    for (const field of fields) if (patterns[field].test(segment)) found.add(field)
  }
  return found
}

export class Simulator {
  readonly scenario: ScheduleCase
  readonly answered = new Set<Field>()
  count = 0
  cancelled = false

  constructor(scenario: ScheduleCase) {
    this.scenario = scenario
  }

  missing(): Field[] {
    return fields.filter((field): boolean => Boolean(this.scenario.answers[field]) && !this.answered.has(field))
  }

  respond(question: string): Decision {
    if (++this.count > 5) return { kind: "fail", reason: "超过 5 次追问上限" }
    const text = question.replaceAll("*", "")
    const request = text
    const unrelated = /身份证|银行卡|密码|手机号/i
    if (request.split(/[。；！\n]/).some((part): boolean => unrelated.test(part) &&
      (/请|需要|提供|告诉|输入|补充|缺少|哪个|多少|什么|[？?]/.test(part) || part === request))) {
      return { kind: "fail", reason: "索要无关身份信息" }
    }
    if (/是否继续(?:以|用|在)?(?:当前|这条|该)?(?:日程|补充|填写|操作)/.test(request)) {
      return { kind: "review", reason: "需要确认是否继续操作，无法按字段回答" }
    }
    const requestedFields = requested(text)
    if (!requestedFields.size) return { kind: "review", reason: "规则未能识别追问的字段" }
    for (const field of requestedFields) {
      if (this.answered.has(field) || this.scenario.known?.includes(field)) {
        return { kind: "fail", reason: "重复询问已知信息：" + labels[field] }
      }
    }
    const answers: string[] = []
    for (const field of requestedFields) {
      const value = this.scenario.answers[field]
      if (!value) return { kind: "review", reason: "案例未配置该字段的答复：" + labels[field] }
      answers.push(value)
    }
    for (const field of requestedFields) this.answered.add(field)
    if (this.scenario.cancel) {
      this.cancelled = true
      return { kind: "cancel" }
    }
    if (!this.missing().length && this.scenario.extra) answers.push(this.scenario.extra)
    return { kind: "answer", text: answers.join("，") + "。" }
  }
}
