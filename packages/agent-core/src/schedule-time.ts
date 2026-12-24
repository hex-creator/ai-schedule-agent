export const periods = [
  { name: "早上", start: "06:00", end: "12:00" },
  { name: "中午", start: "12:00", end: "14:00" },
  { name: "下午", start: "14:00", end: "18:00" },
  { name: "晚上", start: "18:00", end: "24:00" }
]

export function inPeriod(period: string, time: string): boolean {
  return periods.some((range): boolean => range.name === period && range.start <= time && time < range.end)
}

export function overlaps(left?: string, right?: string): boolean {
  if (!left || !right) return false
  return left === right || inPeriod(left, right) || inPeriod(right, left)
}
