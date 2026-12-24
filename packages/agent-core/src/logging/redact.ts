const mask = "[已脱敏]"
const credential = /(?:apikey|privatekey|password|passwd|secret|authorization|cookie|token|credentials?|密码|密钥|令牌|^auth)$/i
const privateField = /^(?:mobile|phone|phonenumber|email|idcard|idnumber|cardnumber|bankcard|手机号|身份证号|银行卡号)$/i

function scrub(text: string): string {
  for (const key of [process.env.ANTHROPIC_API_KEY, process.env.ANTHROPIC_AUTH_TOKEN,
    process.env.SIMULATOR_API_KEY, process.env.SIMULATOR_AUTH_TOKEN, process.env.JUDGE_API_KEY, process.env.JUDGE_AUTH_TOKEN]) {
    if (key) text = text.replaceAll(key, mask)
  }
  return text
    .replace(/\b(?:Bearer|Basic)\s+[\w.+/=-]+/gi, mask)
    .replace(/\b(?:sk|rk)-[\w-]{8,}/gi, mask)
    .replace(/((?:cookie|authorization|proxy-authorization)\s*[:：])[^\r\n]*/gi, `$1${mask}`)
    .replace(/((?:api[ _-]?key|password|passwd|secret|authorization|token|密码|密钥|令牌)["']?\s*(?:[:=：]|是|为)\s*)(?:"[^"]*"|'[^']*'|[^\s,，。;；}]+)/gi, `$1${mask}`)
    .replace(/(?<![\w.+%-])[\w.+%-]+@[\w.-]+\.[a-z]{2,}/gi, mask)
    .replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, mask)
    .replace(/(?<!\d)(?:\+?86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\d)/g, mask)
    .replace(/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g, mask)
}

export function redact(value: unknown): unknown {
  if (typeof value === "string") {
    if (/^\s*[\[{]/.test(value)) {
      try {
        const parsed: unknown = JSON.parse(value)
        return JSON.stringify(redact(parsed))
      } catch {
        return scrub(value)
      }
    }
    return scrub(value)
  }
  if (typeof value === "number" && value >= 10_000_000_000) return mask
  if (Array.isArray(value)) return value.map((entry: unknown): unknown => redact(entry))
  if (value === null || typeof value !== "object") return value
  const result = new Map<string, unknown>()
  for (const [key, field] of Object.entries(value)) {
    const normalized = key.replace(/[-_\s]/g, "")
    if (/^(?:headers|requestheaders|responseheaders)$/i.test(normalized)) continue
    result.set(scrub(key), credential.test(normalized) || privateField.test(normalized) ? mask : redact(field))
  }
  return Object.fromEntries(result)
}
