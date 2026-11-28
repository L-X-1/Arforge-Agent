import type { Locale } from "@/context/language"
import { MultimodalDiagnosis } from "@arforge-ai/schema/multimodal-diagnosis"
import type { FrontendDiagnosis } from "@arforge-ai/schema/frontend-diagnosis"

export type DiagnosisMode = "error" | "frontend" | "javascript"
export type DiagnosisSeverity = "error" | "warning" | "info"

const language = (locale: Locale) => (locale === "zh" || locale === "zht" ? locale : "en")

export function diagnosisModeLabel(mode: DiagnosisMode, locale: Locale = "en") {
  const labels = {
    en: {
      error: "Error / document",
      frontend: "Frontend HTML / Vue",
      javascript: "JavaScript",
    },
    zh: {
      error: "错误 / 文档",
      frontend: "前端 HTML / Vue",
      javascript: "JavaScript",
    },
    zht: {
      error: "錯誤 / 文件",
      frontend: "前端 HTML / Vue",
      javascript: "JavaScript",
    },
  } as const
  return labels[language(locale)][mode]
}

type DiagnosisOutcome = "passed" | "findings" | "incomplete"

export function diagnosisOutcome(
  result: Pick<MultimodalDiagnosis.Result, "success" | "source" | "signals" | "warnings" | "frontend">,
): DiagnosisOutcome {
  if (!result.source.success || !result.source.text.trim() || result.source.truncated ||
    result.frontend?.syntax?.status === "incomplete" || result.frontend?.templateSyntax?.status === "incomplete" ||
    result.warnings.length > 0)
    return "incomplete"
  if (!result.success || result.signals.length > 0 || result.frontend?.templateSyntax?.status === "error" ||
    result.frontend?.issues.some((issue) => issue.severity !== "info"))
    return "findings"
  return "passed"
}

export function diagnosisStatusLabel(outcome: DiagnosisOutcome, locale: Locale = "en") {
  const labels = {
    en: { passed: "Checks passed", findings: "Review findings", incomplete: "Diagnosis incomplete" },
    zh: { passed: "检查通过", findings: "需要查看发现项", incomplete: "诊断结果不完整" },
    zht: { passed: "檢查通過", findings: "需要查看發現項", incomplete: "診斷結果不完整" },
  } as const
  return labels[language(locale)][outcome]
}

export function diagnosisSeverityLabel(severity: DiagnosisSeverity, locale: Locale = "en") {
  const labels = {
    en: { error: "Error", warning: "Warning", info: "Info" },
    zh: { error: "错误", warning: "警告", info: "信息" },
    zht: { error: "錯誤", warning: "警告", info: "資訊" },
  } as const
  return labels[language(locale)][severity]
}

export function diagnosisSyntaxMessage(
  syntax: NonNullable<NonNullable<MultimodalDiagnosis.Result["frontend"]>["syntax"]>,
  locale: Locale = "en",
  mode: "frontend" | "javascript" = "javascript",
) {
  const lang = language(locale)
  if (mode === "frontend") {
    if (syntax.status === "error") {
      if (lang === "zh") return `内嵌脚本语法错误在第 ${syntax.line} 行、第 ${syntax.column} 列。请检查此处的代码。`
      if (lang === "zht") return `內嵌指令碼語法錯誤在第 ${syntax.line} 行、第 ${syntax.column} 欄。請檢查此處的程式碼。`
      return `Inline script syntax error on line ${syntax.line}, column ${syntax.column}. Check the code at this location.`
    }
    if (syntax.status === "incomplete") {
      if (lang === "zh") return "内嵌脚本未完整检查。请使用较小的完整文件，或确认脚本语言为 JS、JSX、TS 或 TSX。"
      if (lang === "zht") return "內嵌指令碼未完整檢查。請使用較小的完整檔案，或確認語言為 JS、JSX、TS 或 TSX。"
      return "Inline script checking is incomplete. Use a smaller, complete file or a supported JS, JSX, TS, or TSX script."
    }
    if (lang === "zh") return "内嵌脚本语法检查通过。"
    if (lang === "zht") return "內嵌指令碼語法檢查通過。"
    return "Inline script syntax check passed."
  }
  if (syntax.status === "error") {
    if (lang === "zh") return `语法错误在第 ${syntax.line} 行、第 ${syntax.column} 列。请先检查这里。`
    if (lang === "zht") return `語法錯誤在第 ${syntax.line} 行、第 ${syntax.column} 欄。請先檢查這裡。`
    return `Syntax error on line ${syntax.line}, column ${syntax.column}. Check this location first.`
  }
  if (syntax.status === "incomplete") {
    if (lang === "zh") return "未能完整检查语法。请改用一个较小的完整文件或函数。"
    if (lang === "zht") return "未能完整檢查語法。請改用一個較小的完整檔案或函式。"
    return "Syntax checking is incomplete. Try a smaller, complete file or function."
  }
  if (lang === "zh") return "语法检查通过。"
  if (lang === "zht") return "語法檢查通過。"
  return "Syntax check passed."
}

const templateReasons: Record<string, Record<ReturnType<typeof language>, string>> = {
  X_INVALID_EXPRESSION: {
    en: "Check the expression in the directive or interpolation.",
    zh: "检查指令或插值中的表达式。",
    zht: "檢查指令或插值中的運算式。",
  },
  X_MISSING_END_TAG: {
    en: "Check that the tag has a matching closing tag.",
    zh: "检查此标签是否有对应的结束标签。",
    zht: "檢查此標籤是否有對應的結束標籤。",
  },
  X_MISSING_INTERPOLATION_END: {
    en: "Close the interpolation with }}.",
    zh: "用 }} 结束插值。",
    zht: "用 }} 結束插值。",
  },
  X_V_FOR_MALFORMED_EXPRESSION: {
    en: "Check the v-for expression, for example item in items.",
    zh: "检查 v-for 表达式，例如 item in items。",
    zht: "檢查 v-for 運算式，例如 item in items。",
  },
  SFC_DUPLICATE_TEMPLATE: {
    en: "Keep a single top-level <template> block.",
    zh: "保留一个顶层 <template> 块。",
    zht: "保留一個頂層 <template> 區塊。",
  },
}

export function diagnosisTemplateMessage(
  syntax: NonNullable<NonNullable<MultimodalDiagnosis.Result["frontend"]>["templateSyntax"]>,
  locale: Locale = "en",
) {
  const lang = language(locale)
  if (syntax.status === "passed") return {
    en: "Vue template syntax check passed.",
    zh: "Vue 模板语法检查通过。",
    zht: "Vue 模板語法檢查通過。",
  }[lang]
  if (syntax.status === "incomplete") return {
    en: "Vue template checking is incomplete. Use a complete file with an inline HTML template. Check external or preprocessed templates in the Vue project.",
    zh: "Vue 模板未完整检查。请使用含内嵌 HTML 模板的完整文件。外部模板和 Pug 等预处理格式请在 Vue 项目中检查。",
    zht: "Vue 模板未完整檢查。請使用包含內嵌 HTML 模板的完整檔案。外部模板和 Pug 等前處理格式請在 Vue 專案中檢查。",
  }[lang]
  const position = {
    en: `Vue template error on line ${syntax.line}, column ${syntax.column}.`,
    zh: `Vue 模板错误在第 ${syntax.line} 行、第 ${syntax.column} 列。`,
    zht: `Vue 模板錯誤在第 ${syntax.line} 行、第 ${syntax.column} 欄。`,
  }[lang]
  const help = templateReasons[syntax.reason]?.[lang] ?? {
    en: "Review the tag or directive at this position.",
    zh: "检查此处的模板标签或指令。",
    zht: "檢查此處的模板標籤或指令。",
  }[lang]
  return lang === "en" ? `${position} ${help}` : position + help
}

export function diagnosisModeHint(mode: DiagnosisMode, locale: Locale = "en") {
  const hints = {
    en: {
      error: "Extracts local text, identifies error signals, and searches workspace code.",
      frontend: "Choose an HTML or Vue file. Checks inline scripts, Vue templates, HTML mount targets, and asset references.",
      javascript: "Checks the syntax of JavaScript, JSX, TypeScript, and TSX files without running them.",
    },
    zh: {
      error: "提取本地文本、识别错误信号，并搜索工作区代码。",
      frontend: "填写 HTML 或 Vue 文件路径。检查内嵌脚本、Vue 模板、HTML 挂载目标和资源引用。",
      javascript: "检查 JavaScript、JSX、TypeScript 和 TSX 文件的语法，整个过程只读取源代码。",
    },
    zht: {
      error: "擷取本機文字、識別錯誤訊號，並搜尋工作區程式碼。",
      frontend: "填寫 HTML 或 Vue 檔案路徑。檢查內嵌指令碼、Vue 模板、HTML 掛載目標和資源引用。",
      javascript: "檢查 JavaScript、JSX、TypeScript 和 TSX 檔案的語法，整個過程只讀取原始碼。",
    },
  } as const
  return hints[language(locale)][mode]
}

export function diagnosisSourceLabel(source: MultimodalDiagnosis.Source["type"], locale: Locale) {
  return {
    en: { document: "Document text", provided_text: "Pasted text", image_ocr: "Text recognized from image",
      missing: "File missing", unsupported: "Unsupported source" },
    zh: { document: "文档文本", provided_text: "粘贴文本", image_ocr: "图像识别文本",
      missing: "文件不存在", unsupported: "不支持的来源" },
    zht: { document: "文件文字", provided_text: "貼上文字", image_ocr: "圖像辨識文字",
      missing: "檔案不存在", unsupported: "不支援的來源" },
  }[language(locale)][source]
}

export function diagnosisPositionCopy(line: number, column: number, locale: Locale) {
  return {
    en: { show: `View analyzed text · Line ${line}, column ${column}`, snapshot: "Text captured when this check ran.",
      copy: "Copy file location", copied: "Location copied.", error: "Clipboard unavailable. Select the location to copy it." },
    zh: { show: `查看受检片段 · 第 ${line} 行、第 ${column} 列`, snapshot: "这是本次检查读取的文本。",
      copy: "复制文件位置", copied: "已复制位置。", error: "剪贴板不可用，可选中位置手动复制。" },
    zht: { show: `查看受檢片段 · 第 ${line} 行、第 ${column} 欄`, snapshot: "這是本次檢查讀取的文字。",
      copy: "複製檔案位置", copied: "已複製位置。", error: "剪貼簿無法使用，可選取位置手動複製。" },
  }[language(locale)]
}

export type DiagnosisSourceKind = "javascript" | "inline" | "template"
type SourceLine = {
  number: number
  before: string
  mark?: string
  after?: string
}
const startsWithLowSurrogate = (text: string, offset: number) => /[\uDC00-\uDFFF]/u.test(text.charAt(offset))
const excerptLength = 160
const leadingContext = 72

export function diagnosisSourceFrame(
  source: MultimodalDiagnosis.Source,
  syntax: FrontendDiagnosis.SyntaxCheck,
  kind: DiagnosisSourceKind,
) {
  if (!source.success || source.truncated || syntax.status !== "error") return
  if (source.type !== "document" && source.type !== "provided_text") return
  // Inline offsets combine HTML positions with JavaScript parser positions.
  // Their line conventions differ for Unicode separators, so avoid guessing.
  if (kind === "inline" && /[\u2028\u2029]/u.test(source.text)) return
  const separator = kind === "template" ? /\r?\n/u : /\r\n|[\r\n\u2028\u2029]/u
  const lines = source.text.split(separator)
  const target = lines[syntax.line - 1]
  const offset = syntax.column - 1
  if (target === undefined || offset < 0 || offset > target.length) return
  const point = offset > 0 && startsWithLowSurrogate(target, offset) ? offset - 1 : offset
  const start = Math.max(0, point - leadingContext)
  const end = Math.min(target.length, start + excerptLength)
  const first = Math.max(0, syntax.line - 3)
  const frame = lines.slice(first, syntax.line + 2).map((text, index): SourceLine => {
    const number = first + index + 1
    if (number !== syntax.line) {
      const length = excerptLength - Number(startsWithLowSurrogate(text, excerptLength))
      return { number, before: text.length > length ? text.slice(0, length) + "…" : text }
    }
    const markerEnd = Math.min(target.length, point + (startsWithLowSurrogate(target, point + 1) ? 2 : 1))
    const left = start - Number(startsWithLowSurrogate(target, start))
    const right = end - Number(startsWithLowSurrogate(target, end))
    return {
      number,
      before: (left ? "…" : "") + target.slice(left, point),
      mark: target.slice(point, markerEnd),
      after: target.slice(markerEnd, right) + (right < target.length ? "…" : ""),
    }
  })
  return {
    line: syntax.line,
    column: syntax.column,
    lines: frame,
    location: source.type === "document" && source.engine === MultimodalDiagnosis.UTF8FileEngine && source.path
      ? `${source.path}:${syntax.line}:${syntax.column}`
      : undefined,
  }
}
