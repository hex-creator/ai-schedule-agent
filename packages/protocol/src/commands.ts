type Platform = "cli" | "web"

const registry = [
  { action: "help", name: "/help", description: "查看帮助", platforms: ["cli", "web"] },
  { action: "compact", name: "/compact", description: "立即压缩历史问答", platforms: ["cli", "web"] },
  { action: "clear", name: "/clear", description: "清空当前对话和未保存的进度", platforms: ["cli", "web"] },
  { action: "exit", name: "/exit", description: "退出助手", platforms: ["cli"] }
] as const satisfies readonly { action: string, name: `/${string}`, description: string, platforms: readonly Platform[] }[]

export type SlashCommand = typeof registry[number]

export function commandsFor(platform: Platform): SlashCommand[] {
  return registry.filter((command): boolean => command.platforms.some((item): boolean => item === platform))
}
