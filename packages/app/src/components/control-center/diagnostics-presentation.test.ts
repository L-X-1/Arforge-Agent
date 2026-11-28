import { describe, expect, test } from "bun:test"
import {
  diagnosisModeHint,
  diagnosisModeLabel,
  diagnosisOutcome,
  diagnosisSeverityLabel,
  diagnosisStatusLabel,
  diagnosisSyntaxMessage,
  diagnosisTemplateMessage,
  diagnosisSourceFrame,
  diagnosisSourceLabel,
} from "./diagnostics-presentation"

describe("diagnostics presentation", () => {
  test("keeps mode labels understandable for each supported locale", () => {
    expect(diagnosisModeLabel("error", "en")).toBe("Error / document")
    expect(diagnosisModeLabel("frontend", "zh")).toBe("前端 HTML / Vue")
    expect(diagnosisModeLabel("javascript", "zht")).toBe("JavaScript")
  })

  test("maps deterministic outcomes and severities to user-facing text", () => {
    expect(diagnosisStatusLabel("passed", "zh")).toBe("检查通过")
    expect(diagnosisStatusLabel("findings", "en")).toBe("Review findings")
    expect(diagnosisStatusLabel("incomplete", "zht")).toBe("診斷結果不完整")
    expect(diagnosisSeverityLabel("error", "zht")).toBe("錯誤")
    expect(diagnosisSeverityLabel("info", "en")).toBe("Info")
  })

  test("distinguishes clean results, detected signals, and incomplete checks", () => {
    const clean = {
      success: true,
      source: { success: true, type: "document" as const, path: "check.log", text: "Startup complete", truncated: false },
      signals: [],
      warnings: [],
    }
    expect(diagnosisOutcome(clean)).toBe("passed")
    expect(diagnosisOutcome({
      ...clean,
      signals: [{ kind: "exception", value: "TypeError", raw: "TypeError: invalid value" }],
    })).toBe("findings")
    expect(diagnosisOutcome({ ...clean, source: { ...clean.source, success: false } })).toBe("incomplete")
    expect(diagnosisOutcome({ ...clean, source: { ...clean.source, truncated: true } })).toBe("incomplete")
    expect(diagnosisOutcome({ ...clean, warnings: ["Workspace code search unavailable"] })).toBe("incomplete")
  })

  test("explains the selected mode before a user runs it", () => {
    expect(diagnosisModeHint("frontend", "zh")).toContain("挂载目标")
    expect(diagnosisModeHint("javascript", "en")).toContain("TypeScript")
  })

  test("gives the exact syntax position and explains incomplete source checks", () => {
    expect(diagnosisSyntaxMessage({ status: "error", line: 2, column: 16, reason: "UnexpectedToken" }, "zh"))
      .toContain("第 2 行、第 16 列")
    expect(diagnosisSyntaxMessage({ status: "incomplete" }, "en")).toContain("smaller, complete")
    expect(diagnosisSyntaxMessage({ status: "error", line: 4, column: 40, reason: "UnexpectedToken" }, "zh", "frontend"))
      .toContain("内嵌脚本语法错误在第 4 行、第 40 列")
  })

  test("gives template-specific positions and repair hints in the report language", () => {
    const syntax = { status: "error", line: 5, column: 25, reason: "X_INVALID_EXPRESSION" } as const
    expect(diagnosisTemplateMessage(syntax, "zh")).toBe("Vue 模板错误在第 5 行、第 25 列。检查指令或插值中的表达式。")
    expect(diagnosisTemplateMessage(syntax, "zht")).toContain("第 5 行、第 25 欄")
    expect(diagnosisTemplateMessage({ status: "incomplete" }, "en")).toContain("inline HTML template")
  })

  test("shows the checked CRLF snapshot with an exact file position and keeps pasted text distinct", () => {
    const source = { success: true, type: "document" as const, path: "src/示例.vue", text: "before\r\n  😀title +\r\nafter",
      truncated: false, engine: "utf8-file" }
    const syntax = { status: "error", line: 2, column: 5, reason: "X_INVALID_EXPRESSION" } as const
    expect(diagnosisSourceFrame(source, syntax, "template")).toEqual({
      line: 2,
      column: 5,
      location: "src/示例.vue:2:5",
      lines: [{ number: 1, before: "before" },
        { number: 2, before: "  😀", mark: "t", after: "itle +" },
        { number: 3, before: "after" }],
    })
    expect(diagnosisSourceFrame({ ...source, type: "provided_text" }, syntax, "template")?.location).toBeUndefined()
    expect(diagnosisSourceFrame({ ...source, engine: "ooxml" }, syntax, "template")?.location).toBeUndefined()
    expect(diagnosisSourceFrame({ ...source, engine: undefined }, syntax, "template")?.location).toBeUndefined()
    expect(diagnosisSourceLabel("provided_text", "zh")).toBe("粘贴文本")
    expect(diagnosisSourceFrame({ ...source, truncated: true }, syntax, "template")).toBeUndefined()
    expect(diagnosisSourceFrame(source, { ...syntax, column: 300 }, "template")).toBeUndefined()
  })

  test("bounds long lines, keeps a supplementary character intact, and handles end-of-line positions", () => {
    const text = "a".repeat(250) + "😀" + "b".repeat(250)
    const source = { success: true, type: "document" as const, path: "main.js", text, truncated: false }
    const syntax = { status: "error", line: 1, column: 252, reason: "UnexpectedToken" } as const
    const target = diagnosisSourceFrame(source, syntax, "javascript")?.lines[0]
    expect(target?.mark).toBe("😀")
    expect(target?.before.startsWith("…")).toBe(true)
    expect(target?.after?.endsWith("…")).toBe(true)
    expect((target?.before.length ?? 0) + (target?.mark?.length ?? 0) + (target?.after?.length ?? 0)).toBeLessThanOrEqual(162)
    const ending = diagnosisSourceFrame({ ...source, text: "value +" }, { ...syntax, column: 8 }, "javascript")
    expect(ending?.lines[0]).toMatchObject({ before: "value +", mark: "", after: "" })
  })
})
