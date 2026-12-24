export function formatContextUsage(fraction: number): string {
  if (fraction === 0) return "0%"
  const percent = fraction * 100
  if (percent < 0.01) return "<0.01%"
  return `${Number(percent.toFixed(percent < 1 ? 2 : 1))}%`
}
