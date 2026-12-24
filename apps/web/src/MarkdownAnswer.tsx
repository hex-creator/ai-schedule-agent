import type { ReactElement } from "react"
import Markdown from "react-markdown"
import remarkGfm from "remark-gfm"

export default function MarkdownAnswer({ text }: { text: string }): ReactElement {
  return <div className="prose"><Markdown remarkPlugins={[remarkGfm]} skipHtml
    components={{ img: (): null => null }}>{text}</Markdown></div>
}
