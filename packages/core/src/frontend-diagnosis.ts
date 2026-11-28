import { FrontendDiagnosis } from "@arforge-ai/schema/frontend-diagnosis"
import { parse, type ParserOptions } from "@babel/parser"
import { compile, ErrorCodes, NodeTypes, parse as parseVue, type AttributeNode, type CompilerError, type ElementNode } from "@vue/compiler-dom"
import { htmlAttribute, htmlScriptKind, htmlSourceElements } from "./html-source"
import * as AssetLocalization from "./runtime/asset-localization"

export const MAX_SOURCE_CHARS = 250_000
const MAX_EXTERNAL_ASSETS = 32

export type AnalyzeInput = {
  readonly source: string
  readonly sourceTruncated?: boolean
  readonly path: string
  readonly mode: FrontendDiagnosis.Mode
}

type MutableIssue = FrontendDiagnosis.Issue

type Delimiter = "{" | "(" | "["

const closing: Record<Delimiter, string> = {
  "{": "}",
  "(": ")",
  "[": "]",
}

const issueForDelimiter = (delimiter: Delimiter): FrontendDiagnosis.IssueCode => {
  switch (delimiter) {
    case "{":
      return "unbalanced_braces"
    case "(":
      return "unbalanced_parentheses"
    case "[":
      return "unbalanced_brackets"
  }
}

const indexLines = (source: string) => {
  const offsets = [0]
  for (let index = source.indexOf("\n"); index !== -1; index = source.indexOf("\n", index + 1)) {
    offsets.push(index + 1)
  }
  return (offset: number) => {
    let low = 1
    let high = offsets.length
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if (offsets[middle]! <= offset) low = middle + 1
      else high = middle
    }
    return low
  }
}

const issue = (
  code: FrontendDiagnosis.IssueCode,
  severity: FrontendDiagnosis.Severity,
  message: string,
  line?: number,
  detail?: string,
): MutableIssue => ({
  code,
  severity,
  message,
  ...(line === undefined ? {} : { line }),
  ...(detail === undefined ? {} : { detail }),
})

const isExternalUrl = (value: string) => /^https?:\/\//i.test(value) || value.startsWith("//")

/** Keep external asset URLs useful without allowing query values into metadata. */
const redactAssetURL = (value: string) => {
  try {
    const url = new URL(value.startsWith("//") ? `https:${value}` : value)
    url.username = ""
    url.password = ""
    url.hash = ""
    for (const key of new Set(url.searchParams.keys())) url.searchParams.set(key, "[REDACTED]")
    return url.toString()
  } catch {
    return "[REDACTED_URL]"
  }
}

const safeAssetURL = (value: string) => (isExternalUrl(value) ? redactAssetURL(value) : value)

const scanJavascript = (source: string): ReadonlyArray<MutableIssue> => {
  const issues: MutableIssue[] = []
  const stack: Array<{ readonly delimiter: Delimiter; readonly line: number }> = []
  let state: "code" | "single" | "double" | "template" | "line_comment" | "block_comment" = "code"
  let stateLine = 1
  let line = 1

  for (let index = 0; index < source.length; index += 1) {
    const current = source[index]
    const next = source[index + 1]
    if (source[index - 1] === "\n") line += 1

    if (state === "line_comment") {
      if (current === "\n" || current === "\r") state = "code"
      continue
    }
    if (state === "block_comment") {
      if (current === "*" && next === "/") {
        state = "code"
        index += 1
      }
      continue
    }
    if (state === "single" || state === "double" || state === "template") {
      if (current === "\\") {
        index += 1
        continue
      }
      const terminator = state === "single" ? "'" : state === "double" ? '"' : "`"
      if (current === terminator) state = "code"
      continue
    }

    if (current === "/" && next === "/") {
      state = "line_comment"
      index += 1
      continue
    }
    if (current === "/" && next === "*") {
      state = "block_comment"
      stateLine = line
      index += 1
      continue
    }
    if (current === "'" || current === '"' || current === "`") {
      state = current === "'" ? "single" : current === '"' ? "double" : "template"
      stateLine = line
      continue
    }
    if (current === "{" || current === "(" || current === "[") {
      stack.push({ delimiter: current, line })
      continue
    }
    if (current === "}" || current === ")" || current === "]") {
      const top = stack.at(-1)
      if (top && closing[top.delimiter] === current) stack.pop()
      else
        issues.push(
          issue(
            "stray_closing_delimiter",
            "error",
            `Stray closing delimiter ${current} does not match the active JavaScript scope`,
            line,
          ),
        )
    }
  }

  if (state === "single" || state === "double" || state === "template")
    issues.push(issue("unterminated_string", "error", "JavaScript string or template literal is not closed", stateLine))
  if (state === "block_comment")
    issues.push(issue("unterminated_comment", "error", "JavaScript block comment is not closed", stateLine))

  for (const unmatched of stack)
    issues.push(
      issue(
        issueForDelimiter(unmatched.delimiter),
        "error",
        `Unbalanced JavaScript delimiter ${unmatched.delimiter}; expected ${closing[unmatched.delimiter]}`,
        unmatched.line,
      ),
    )
  return issues
}

function checkScriptSyntax(
  source: string,
  path: string,
  sourceType?: ParserOptions["sourceType"],
): FrontendDiagnosis.SyntaxCheck {
  const extension = /\.[a-z]+$/i.exec(path)?.[0]?.toLowerCase()
  const module = extension === ".mjs" || extension === ".mts"
  const commonJS = extension === ".cjs" || extension === ".cts"
  const plugins: NonNullable<ParserOptions["plugins"]> = []
  if (extension === ".ts" || extension === ".tsx" || extension === ".mts" || extension === ".cts") {
    plugins.push(["typescript", { dts: /\.d\.[cm]?ts$/i.test(path), disallowAmbiguousJSXLike: module || commonJS }])
  }
  if (extension === ".jsx" || extension === ".tsx") plugins.push("jsx")
  try {
    parse(source, {
      sourceType: sourceType ?? (module ? "module" : commonJS ? "commonjs" : "unambiguous"),
      attachComment: false,
      plugins,
    })
    return { status: "passed" }
  } catch (error) {
    if (error instanceof RangeError) return { status: "incomplete" }
    if (error instanceof SyntaxError && "loc" in error && "reasonCode" in error) {
      const loc = error.loc
      if (typeof loc === "object" && loc !== null && "line" in loc && "column" in loc &&
        typeof loc.line === "number" && Number.isInteger(loc.line) && loc.line > 0 &&
        typeof loc.column === "number" && Number.isInteger(loc.column) && loc.column >= 0 &&
        typeof error.reasonCode === "string" && /^[a-z][a-z0-9]{0,79}$/i.test(error.reasonCode))
        return { status: "error", line: loc.line, column: loc.column + 1, reason: error.reasonCode }
    }
    throw error
  }
}

const dedupeIssues = (issues: ReadonlyArray<MutableIssue>) => {
  const seen = new Set<string>()
  return issues.filter((item) => {
    const key = `${item.code}\u0000${item.line ?? 0}\u0000${item.detail ?? item.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const mapScriptIssues = (startLine: number, script: string) =>
  scanJavascript(script).map((item) => ({
    ...item,
    ...(item.line === undefined ? {} : { line: startLine + item.line - 1 }),
  }))

function checkVueTemplate(source: string, truncated: boolean): FrontendDiagnosis.SyntaxCheck | undefined {
  if (truncated) return { status: "incomplete" }
  const attribute = (node: ElementNode, name: string) =>
    node.props.find((prop): prop is AttributeNode => prop.type === NodeTypes.ATTRIBUTE && prop.name === name)
  const language = (node: ElementNode) => attribute(node, "lang")?.value?.content.trim().toLowerCase()
  let origin = { line: 1, column: 1 }
  const failure = (error: CompilerError): FrontendDiagnosis.SyntaxCheck => {
    const { code, loc } = error
    if (typeof code !== "number" || !loc) return { status: "incomplete" }
    return {
      status: "error",
      line: origin.line + loc.start.line - 1,
      column: loc.start.column + (loc.start.line === 1 ? origin.column - 1 : 0),
      reason: ErrorCodes[code] ?? `VueCompiler${code}`,
    }
  }
  try {
    const errors: CompilerError[] = []
    const root = parseVue(source, { parseMode: "sfc", onError: (error) => { errors.push(error) } })
    const elements = root.children.filter((node) => node.type === NodeTypes.ELEMENT)
    const [template, duplicate] = elements.filter((node) => node.tag === "template")
    if (!template) return
    if (duplicate) return {
      status: "error",
      line: duplicate.loc.start.line,
      column: duplicate.loc.start.column,
      reason: "SFC_DUPLICATE_TEMPLATE",
    }
    const lang = language(template)
    if (attribute(template, "src") || (lang && lang !== "html")) return { status: "incomplete" }
    const error = errors.find(({ loc }) => loc && loc.start.offset >= template.loc.start.offset &&
      loc.start.offset < template.loc.end.offset)
    if (error) return failure(error)
    const content = template.innerLoc
    if (!content) return { status: "incomplete" }
    origin = content.start
    const typescript = elements.some((node) => node.tag === "script" && /^(?:ts|tsx)$/.test(language(node) ?? ""))
    compile(content.source, {
      mode: "module",
      expressionPlugins: typescript ? ["typescript"] : [],
      onWarn() {},
    })
    return { status: "passed" }
  } catch (error) {
    if (error instanceof RangeError) return { status: "incomplete" }
    if (!(error instanceof SyntaxError) || !("code" in error)) throw error
    return failure(error as CompilerError)
  }
}

const addFrontendChecks = (source: string, path: string, truncated: boolean, issues: MutableIssue[]) => {
  const lineAt = indexLines(source)
  const component = /\.vue$/i.test(path)
  const elements = htmlSourceElements(source, component)
  const scriptTags = elements.filter(node => node.tagName === "script")
  const templateSyntax = component ? checkVueTemplate(source, truncated) : undefined
  const scripts: Array<{ readonly body: string; readonly offset: number }> = []
  let syntax: FrontendDiagnosis.SyntaxCheck | undefined = truncated ? { status: "incomplete" } : undefined
  let inline = 0
  let external = 0
  let blocking = 0
  const externalAssets: FrontendDiagnosis.ExternalAsset[] = []

  for (const node of scriptTags) {
    const location = node.sourceCodeLocation
    const open = location?.startTag
    if (!open) continue
    const end = location.endTag
    if (!end && !truncated) issues.push(issue("unclosed_script", "error", "The <script> element requires a closing tag", open.startLine))
    const kind = component ? "module" : htmlScriptKind(node)
    const url = htmlAttribute(node, "src")
    if (url !== undefined && kind !== "data") {
      external += 1
      if (!url.trim()) continue
      const displayURL = safeAssetURL(url.trim())
      const nonBlocking = component || kind === "module" ||
        htmlAttribute(node, "async") !== undefined || htmlAttribute(node, "defer") !== undefined
      if (!nonBlocking) {
        blocking += 1
        issues.push(issue("blocking_script", "warning", `External script is blocking page parsing: ${displayURL}`, open.startLine))
      }
      if (externalAssets.length < MAX_EXTERNAL_ASSETS)
        externalAssets.push({ kind: "script", url: displayURL, local: !isExternalUrl(url.trim()) })
      continue
    }
    inline += 1
    if (kind === "data" || !end) continue
    const body = source.slice(open.endOffset, end.startOffset)
    if (!body.trim()) continue
    scripts.push({ body, offset: open.endOffset })
    if (truncated) continue
    const lang = component ? htmlAttribute(node, "lang")?.trim().toLowerCase() : undefined
    const checked = lang && !["js", "jsx", "ts", "tsx"].includes(lang)
      ? { status: "incomplete" as const }
      : checkScriptSyntax(body, `script.${lang || "js"}`, component || kind === "module" ? "module" : "script")
    if (checked.status === "error") {
      if (syntax?.status !== "error") {
        syntax = {
          ...checked,
          line: open.endLine + checked.line - 1,
          column: checked.column + (checked.line === 1 ? open.endCol - 1 : 0),
        }
      }
      issues.push(...mapScriptIssues(open.endLine, body))
    } else if (!syntax || (syntax.status === "passed" && checked.status === "incomplete")) {
      syntax = checked
    }
  }

  for (const node of elements) {
    if (node.tagName !== "link") continue
    const url = htmlAttribute(node, "href")?.trim()
    const rel = htmlAttribute(node, "rel")?.toLowerCase().split(/\s+/)
    if (!url || !rel?.includes("stylesheet")) continue
    const displayURL = safeAssetURL(url)
    if (externalAssets.length < MAX_EXTERNAL_ASSETS)
      externalAssets.push({ kind: "stylesheet", url: displayURL, local: !isExternalUrl(url) })
  }

  for (const asset of externalAssets.filter((item) => !item.local))
    issues.push(
      issue(
        "external_asset_not_checked",
        "info",
        `External ${asset.kind} reachability was not checked in local-only diagnosis`,
        undefined,
        asset.url,
      ),
    )

  const scriptSource = scripts.map(item => item.body).join("\n")
  const hasVue = component || scriptSource.includes("createApp") ||
    (scriptSource.includes(".mount") && scriptSource.includes("createRouter"))
  if (hasVue) issues.push(issue("vue_detected", "info", "Vue 3 application patterns detected"))

  if (hasVue && !component && !truncated) {
    const ids = new Set(elements.map(node => htmlAttribute(node, "id")))
    for (const { body, offset } of scripts) {
      for (const match of body.matchAll(/\.mount\s*\(\s*["'](#[-\w]+)["']\s*\)/g)) {
        const target = match[1]!
        if (!ids.has(target.slice(1))) {
          issues.push(issue("missing_mount_target", "error", `Vue mount target ${target} was not found in HTML`, lineAt(offset + match.index)))
        }
      }
    }
  }

  const icons = elements.map(node => htmlAttribute(node, "prefix-icon")).filter(Boolean)
  if (icons.length > 0)
    issues.push(
      issue(
        "prefix_icon_literal",
        "warning",
        `Found ${icons.length} prefix-icon string value(s); verify registered Vue icon components`,
        undefined,
        [...new Set(icons)].join(", "),
      ),
    )

  if (/createRouter\s*\(/.test(scriptSource) && !/create(?:Web(?:Hash)?|Memory)History\s*\(/.test(scriptSource))
    issues.push(issue("router_history_unclear", "warning", "Vue Router history mode could not be determined"))

  if (/\bapp\s*=\s*createApp\s*\(/.test(scriptSource) && !/\b(?:var|let|const)\s+app\s*=\s*createApp\s*\(/.test(scriptSource))
    issues.push(issue("undeclared_app", "warning", "app = createApp(...) is assigned without var, let, or const"))

  return {
    script: { tags: scriptTags.length, inline, external, blocking },
    framework: hasVue ? ("vue3" as const) : ("none" as const),
    externalAssets,
    syntax,
    templateSyntax,
  }
}

/**
 * Derive the exact pre-fetch asset request fingerprint without contacting the
 * network.  This is intentionally a preview-only projection: a later
 * executor must rediscover the source, ask the ActionGateway for the exact
 * scope, and only then fetch/write.  Invalid input becomes a bounded reason,
 * never a thrown UI-breaking error or a leaked URL.
 */
export const assetLocalizationPreview = (
  htmlResource: string,
  source: string,
): FrontendDiagnosis.AssetLocalizationPreview => {
  const base = {
    execution: "preview_only" as const,
    htmlResource,
    assetRoot: "vendor",
    references: [] as Array<{ readonly kind: "script" | "stylesheet"; readonly url: string }>,
    networkScopeCount: 0,
  }
  if (!/\.html?$/i.test(htmlResource))
    return {
      ...base,
      status: "none",
      reason: "Asset localization preview is available for HTML files only.",
    }
  if (!source.trim())
    return {
      ...base,
      status: "blocked",
      reason: "No HTML source is available for an asset localization preview.",
    }
  try {
    const discovery = AssetLocalization.discover({ htmlResource, html: source })
    return {
      ...base,
      status: discovery.references.length > 0 ? "ready" : "none",
      assetRoot: discovery.assetRoot,
      discoveryDigest: discovery.requestDigest,
      references: discovery.references.map((reference) => ({
        kind: reference.kind,
        url: redactAssetURL(reference.url),
      })),
      networkScopeCount: discovery.networkScope.length,
      ...(discovery.references.length === 0
        ? { reason: "No external script or stylesheet references need localization." }
        : {}),
    }
  } catch (error) {
    const code = error instanceof AssetLocalization.AssetLocalizationError ? error.code : "invalid_html"
    return {
      ...base,
      status: "blocked",
      reason: `Asset localization preview is unavailable (${code}).`,
    }
  }
}

/**
 * Deterministic local-only replacement for the legacy Python frontend and JS
 * validators. It never fetches URLs, executes JavaScript, or writes assets;
 * callers that need network access must use the canonical webfetch/egress
 * pipeline and callers that need a mutation must use the canonical write
 * pipeline.
 */
export const analyze = (input: AnalyzeInput): FrontendDiagnosis.Report => {
  const normalized = input.source.replaceAll("\u0000", "")
  const truncated = input.sourceTruncated === true || normalized.length > MAX_SOURCE_CHARS
  const source = normalized.slice(0, MAX_SOURCE_CHARS)
  const issues: MutableIssue[] = []
  const lineCount = source.length === 0 ? 0 : source.split(/\r?\n/).length
  if (!source.trim()) issues.push(issue("empty_source", "error", "The source is empty"))

  let script: FrontendDiagnosis.ScriptSummary | undefined
  let syntax: FrontendDiagnosis.SyntaxCheck | undefined
  let templateSyntax: FrontendDiagnosis.SyntaxCheck | undefined
  let framework: FrontendDiagnosis.Framework = "none"
  let externalAssets: FrontendDiagnosis.ExternalAsset[] = []
  let localizationPreview: FrontendDiagnosis.AssetLocalizationPreview | undefined
  if (input.mode === "frontend") {
    const checks = addFrontendChecks(source, input.path, truncated, issues)
    script = checks.script
    syntax = checks.syntax
    templateSyntax = checks.templateSyntax
    framework = checks.framework
    externalAssets = checks.externalAssets
    if (!truncated) localizationPreview = assetLocalizationPreview(input.path, source)
  } else {
    if (source.trim().length > 0 && !truncated) {
      syntax = checkScriptSyntax(source, input.path)
      // Retain the existing structural finding codes on malformed code.
      if (syntax.status === "error") issues.push(...scanJavascript(source))
    } else if (truncated) {
      syntax = { status: "incomplete" }
    }
  }

  const stableIssues = dedupeIssues(issues)
  return {
    schemaVersion: 1,
    localOnly: true,
    mode: input.mode,
    path: input.path,
    success: source.trim().length > 0 && (!syntax || syntax.status === "passed") &&
      (!templateSyntax || templateSyntax.status === "passed") &&
      !stableIssues.some((item) => item.severity === "error"),
    textChars: source.length,
    lineCount,
    truncated,
    ...(script ? { script } : {}),
    ...(syntax ? { syntax } : {}),
    ...(templateSyntax ? { templateSyntax } : {}),
    framework,
    externalAssets,
    ...(localizationPreview ? { assetLocalizationPreview: localizationPreview } : {}),
    issues: stableIssues,
  }
}

export const suggestions = (report: FrontendDiagnosis.Report): ReadonlyArray<string> => {
  const suggestions: string[] = []
  if (report.syntax?.status === "error")
    suggestions.push(`Check syntax on line ${report.syntax.line}, column ${report.syntax.column} (${report.syntax.reason}).`)
  if (report.syntax?.status === "incomplete")
    suggestions.push("Check a smaller, complete script or function so its syntax can be parsed.")
  if (report.templateSyntax?.status === "error") {
    const { line, column, reason } = report.templateSyntax
    suggestions.push(`Check the Vue template on line ${line}, column ${column} (${reason}).`)
  }
  if (report.templateSyntax?.status === "incomplete")
    suggestions.push("Check a complete Vue file with an inline HTML template, or use the project's configured template preprocessor.")
  const errors = report.issues.filter((item) => item.severity === "error")
  const warnings = report.issues.filter((item) => item.severity === "warning")
  for (const item of errors.slice(0, 4)) suggestions.push(`${item.message}${item.line ? ` (line ${item.line})` : ""}.`)
  if (report.issues.some((item) => item.code === "external_asset_not_checked"))
    suggestions.push(
      "Use the approved webfetch path to verify external assets; this local diagnostic never disables TLS verification.",
    )
  if (warnings.length > 0 && suggestions.length < 4)
    suggestions.push(
      "Review the warnings before editing, then rerun multimodal_diagnose with the same mode to verify the fix.",
    )
  if (suggestions.length === 0)
    suggestions.push(
      "No deterministic frontend or JavaScript defects were found; check the browser console for runtime-only failures.",
    )
  return suggestions
}

export const format = (report: FrontendDiagnosis.Report) => {
  const lines = [
    `Frontend diagnosis (${report.mode})`,
    `- local_only: ${report.localOnly}`,
    `- success: ${report.success}`,
    `- path: ${report.path}`,
    `- text_chars: ${report.textChars}`,
    `- lines: ${report.lineCount}`,
    `- truncated: ${report.truncated}`,
    `- framework: ${report.framework}`,
  ]
  if (report.script)
    lines.push(
      `- scripts: tags=${report.script.tags}, inline=${report.script.inline}, external=${report.script.external}, blocking=${report.script.blocking}`,
    )
  if (report.templateSyntax) lines.push(`- vue_template: ${report.templateSyntax.status}`)
  if (report.externalAssets.length > 0) {
    lines.push("", "External assets (reachability intentionally not probed):")
    for (const asset of report.externalAssets.slice(0, 12))
      lines.push(`- ${asset.kind}: ${asset.url} [local=${asset.local}]`)
  }
  if (report.assetLocalizationPreview) {
    const preview = report.assetLocalizationPreview
    lines.push("", "Asset localization preview (read-only; no fetch or write):")
    lines.push(
      `- status: ${preview.status}`,
      `- html_resource: ${preview.htmlResource}`,
      `- asset_root: ${preview.assetRoot}`,
    )
    if (preview.discoveryDigest) lines.push(`- discovery_digest: ${preview.discoveryDigest}`)
    lines.push(`- network_scope_count: ${preview.networkScopeCount}`)
    for (const reference of preview.references.slice(0, 12)) lines.push(`- ${reference.kind}: ${reference.url}`)
    if (preview.reason) lines.push(`- reason: ${preview.reason}`)
  }
  if (report.issues.length > 0) {
    lines.push("", "Issues:")
    for (const item of report.issues.slice(0, 24))
      lines.push(`- [${item.severity}] ${item.code}${item.line ? ` line ${item.line}` : ""}: ${item.message}`)
  }
  lines.push("", "Next steps:", ...suggestions(report).map((item) => `- ${item}`))
  return lines.join("\n")
}
