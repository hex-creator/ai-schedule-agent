import { printParseErrorCode, visit } from "jsonc-parser"

const problems = {
  InvalidSymbol: "存在非法符号或多余文字",
  InvalidNumberFormat: "数字格式无效",
  PropertyNameExpected: "缺少用双引号包围的字段名，请检查末尾多余的逗号",
  ValueExpected: "缺少有效的 JSON 值",
  ColonExpected: "字段名后缺少冒号",
  CommaExpected: "相邻项之间缺少逗号",
  CloseBraceExpected: "缺少右花括号",
  CloseBracketExpected: "缺少右方括号",
  EndOfFileExpected: "JSON 对象后有多余内容",
  InvalidCommentToken: "JSON 中不能包含注释",
  UnexpectedEndOfComment: "JSON 中不能包含注释",
  UnexpectedEndOfString: "字符串缺少结束双引号",
  UnexpectedEndOfNumber: "数字不完整",
  InvalidUnicode: "Unicode 转义无效",
  InvalidEscapeCharacter: "转义字符无效",
  InvalidCharacter: "字符串含未转义的控制字符",
  "<unknown ParseErrorCode>": "JSON 语法错误"
}

export function jsonProblem(source: string): string {
  let detail = ""
  try {
    visit(source, {
      onError(code, _offset, _length, line, column): void {
        if (!detail) detail = `第 ${line + 1} 行第 ${column + 1} 列，${problems[printParseErrorCode(code)]}。`
      }
    }, { disallowComments: true, allowTrailingComma: false })
  } catch (cause) {
    if (!(cause instanceof RangeError)) throw cause
  }
  return "评测结果不是有效 JSON。" + detail
}
