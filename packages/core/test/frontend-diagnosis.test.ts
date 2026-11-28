import { describe, expect, test } from "bun:test"
import { FrontendDiagnosis } from "@arforge-ai/schema/frontend-diagnosis"
import { analyze, format, MAX_SOURCE_CHARS, suggestions } from "@arforge-ai/core/frontend-diagnosis"

describe("FrontendDiagnosis", () => {
  test("diagnoses a valid Vue page without probing the network", () => {
    const report = analyze({
      mode: "frontend",
      path: "index.html",
      source: `<!doctype html>
<html><body><div id="app"></div>
<script src="https://cdn.example.test/vue.js"></script>
<script defer>
const app = createApp({});
app.mount("#app");
</script></body></html>`,
    })

    expect(report).toMatchObject({
      schemaVersion: 1,
      localOnly: true,
      mode: "frontend",
      success: true,
      framework: "vue3",
      script: { tags: 2, inline: 1, external: 1, blocking: 1 },
    })
    expect(report.externalAssets).toEqual([{ kind: "script", url: "https://cdn.example.test/vue.js", local: false }])
    expect(report.assetLocalizationPreview).toMatchObject({
      status: "ready",
      execution: "preview_only",
      htmlResource: "index.html",
      assetRoot: "vendor",
      networkScopeCount: 1,
      references: [{ kind: "script", url: "https://cdn.example.test/vue.js" }],
    })
    expect(report.assetLocalizationPreview?.discoveryDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(report.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "blocking_script", severity: "warning" }),
        expect.objectContaining({ code: "external_asset_not_checked", severity: "info" }),
        expect.objectContaining({ code: "vue_detected", severity: "info" }),
      ]),
    )
    expect(report.issues.some((item) => item.code === "missing_mount_target")).toBe(false)
  })

  test("reports HTML, Vue, and inline JavaScript defects with line numbers", () => {
    const report = analyze({
      mode: "frontend",
      path: "broken.html",
      source: `<html><body>
<script src="https://cdn.example.test/app.js"></script>
<script>
app = createApp({
</script>
<el-button prefix-icon="Edit">Save</el-button>
<script>createRouter({ routes: [] }); app.mount("#missing")</script>`,
    })

    expect(report.success).toBe(false)
    expect(new Set(report.issues.map((item) => item.code))).toEqual(
      new Set([
        "blocking_script",
        "unbalanced_parentheses",
        "unbalanced_braces",
        "external_asset_not_checked",
        "vue_detected",
        "missing_mount_target",
        "prefix_icon_literal",
        "router_history_unclear",
        "undeclared_app",
        "external_asset_not_checked",
      ]),
    )
    expect(report.issues.find((item) => item.code === "unbalanced_braces")?.line).toBe(4)
    expect(suggestions(report).some((item) => item.includes("line 4"))).toBe(true)
  })

  test("redacts query values and fails closed for an unsafe preview path", () => {
    const report = analyze({
      mode: "frontend",
      path: "index.html",
      source: `<html><body><script src="https://cdn.example.test/app.js?token=secret&v=1"></script></body></html>`,
    })
    expect(report.assetLocalizationPreview).toMatchObject({
      status: "ready",
      networkScopeCount: 1,
      references: [{ kind: "script" }],
    })
    const previewURL = report.assetLocalizationPreview?.references[0]?.url ?? ""
    expect(previewURL).toContain("token=")
    expect(previewURL).not.toContain("secret")
    expect(report.externalAssets[0]?.url).toBe("https://cdn.example.test/app.js?token=%5BREDACTED%5D&v=%5BREDACTED%5D")
    expect(report.issues.find((item) => item.code === "external_asset_not_checked")?.detail).not.toContain("secret")
    expect(format(report)).not.toContain("token=secret")

    const blocked = analyze({
      mode: "frontend",
      path: "C:\\outside\\index.html",
      source: "<html><body></body></html>",
    })
    expect(blocked.assetLocalizationPreview).toMatchObject({
      status: "blocked",
      execution: "preview_only",
      networkScopeCount: 0,
    })
    expect(blocked.assetLocalizationPreview?.reason).toContain("unsafe_resource")
  })

  test("ignores delimiters in strings and comments in JavaScript mode", () => {
    const valid = analyze({
      mode: "javascript",
      path: "app.js",
      source: `const text = "{ [ ] }";
// } ] )
function run() { return [1, 2].map((value) => value + 1) }
/* { [ ( ignored ) ] } */`,
    })
    expect(valid.success).toBe(true)
    expect(valid.issues).toEqual([])

    const invalid = analyze({ mode: "javascript", path: "bad.js", source: "function run( { return 1;" })
    expect(invalid.success).toBe(false)
    expect(invalid.issues.map((item) => item.code)).toEqual(
      expect.arrayContaining(["unbalanced_parentheses", "unbalanced_braces"]),
    )
  })

  test("accepts regex literals and nested template expressions in real JavaScript", () => {
    const report = analyze({
      mode: "javascript",
      path: "matcher.mjs",
      source: 'export const closing = /[})]/u;\nexport const label = `item: ${`names ${[1, 2].join(",")}`}`;',
    })
    expect(report.success).toBe(true)
    expect(report.syntax).toEqual({ status: "passed" })
    expect(report.issues).toEqual([])
  })

  test("detects a balanced but syntactically invalid JavaScript statement", () => {
    const report = analyze({
      mode: "javascript",
      path: "example.js",
      source: "const name = 'example';\r\nconst result = ;\r\n",
    })
    expect(report.success).toBe(false)
    expect(report.syntax).toEqual({ status: "error", reason: "UnexpectedToken", line: 2, column: 16 })
    expect(suggestions(report)[0]).toMatch(/line 2/i)
  })

  test("selects JSX and TypeScript grammar using the source filename", () => {
    const source = "const label: string = 'example';\nconst view = <p>{label}</p>;"
    expect(analyze({ mode: "javascript", path: "Component.TSX", source }).syntax).toEqual({ status: "passed" })
    expect(analyze({ mode: "javascript", path: "Component.jsx", source }).syntax).toMatchObject({ status: "error", line: 1 })
    expect(analyze({ mode: "javascript", path: "standalone.cjs", source: "return 1;" }).syntax).toEqual({ status: "passed" })
  })

  test("returns incomplete when input ended at the source limit", () => {
    const report = analyze({ mode: "javascript", path: "partial.js", source: "const value = 1;", sourceTruncated: true })
    expect(report).toMatchObject({ success: false, syntax: { status: "incomplete" }, truncated: true })
    expect(suggestions(report)[0]).toMatch(/smaller, complete/i)
  })

  test("preserves source line numbers after CRLF continuations in embedded scripts", () => {
    const source = ['<html><body>', '<script>', "const value = 'one\\", "two';", ')', '</script>', '</body></html>'].join("\r\n")
    const report = analyze({ mode: "frontend", path: "inline.html", source })
    expect(report.issues).toContainEqual(expect.objectContaining({ code: "stray_closing_delimiter", line: 5 }))
    expect(report.syntax).toMatchObject({ status: "error", line: 5, column: 1 })
  })

  test("checks only actual active scripts and reports the document location", () => {
    const good = analyze({
      mode: "frontend",
      path: "page.html",
      source: [
        '<!-- <script src="https://ignored.example.test/comment.js"></script> -->',
        '<textarea><script src="https://ignored.example.test/text.js"></script></textarea>',
        '<template><script src="https://ignored.example.test/template.js"></script></template>',
        '<script type="application/ld+json">{"content": "[})]"}</script>',
        '<script title="x > y">const pattern = /[})]/u;</script>',
      ].join("\r\n"),
    })
    expect(good).toMatchObject({
      success: true,
      syntax: { status: "passed" },
      externalAssets: [],
      assetLocalizationPreview: { status: "none" },
      script: { tags: 2, inline: 2, external: 0, blocking: 0 },
    })
    const line = '  <script type=module>const result = ;</script>'
    const bad = analyze({ mode: "frontend", path: "page.html", source: "  <p>Check</p>\r\n" + line })
    expect(bad.success).toBe(false)
    expect(bad.syntax).toEqual({ status: "error", line: 2, column: line.indexOf(";") + 1, reason: "UnexpectedToken" })
    const partial = analyze({ mode: "frontend", path: "page.html", source: "<script>const value = 1;", sourceTruncated: true })
    expect(partial).toMatchObject({ success: false, syntax: { status: "incomplete" } })
    expect(partial.assetLocalizationPreview).toBeUndefined()
  })

  test("honors classic versus module scripts and actual loading attributes", () => {
    const source = '<script type="module">export const value = 1</script>'
    expect(analyze({ mode: "frontend", path: "page.html", source }).syntax).toEqual({ status: "passed" })
    expect(analyze({ mode: "frontend", path: "page.html", source: source.replace(' type="module"', "") }).syntax)
      .toMatchObject({ status: "error", line: 1 })
    const scripts = [
      '<script data-defer="on" src="script.js"></script>',
      '<script defer src="ready.js"></script>',
      '<script type=module src="module.js">ignored invalid JS ]</script>',
    ].join("\n")
    const report = analyze({ mode: "frontend", path: "page.html", source: scripts })
    expect(report).toMatchObject({ success: true, script: { tags: 3, inline: 0, external: 3, blocking: 1 } })
    expect(report.issues).toEqual([expect.objectContaining({ code: "blocking_script", line: 1 })])
  })

  test("recognizes Vue single-file component script languages", () => {
    const template = '<template><p>{{ title }}</p></template>'
    const source = template + '\n<script setup lang="ts">\nconst title: string = "你好";\n</script>'
    const good = analyze({ mode: "frontend", path: "App.vue", source })
    expect(good).toMatchObject({ success: true, framework: "vue3", syntax: { status: "passed" } })
    const invalid = analyze({ mode: "frontend", path: "App.vue", source: source.replace('"你好"', "") })
    expect(invalid).toMatchObject({ success: false, syntax: { status: "error", line: 3 } })
    const unsupported = analyze({ mode: "frontend", path: "App.vue", source: source.replace('lang="ts"', 'lang="coffee"') })
    expect(unsupported).toMatchObject({ success: false, syntax: { status: "incomplete" } })
  })

  test("reports the Vue template independently from TypeScript with original CRLF positions", () => {
    const source = [
      '<script setup lang="ts">',
      'const title: string = "用户";',
      '</script>',
      '<template>',
      '  <section :aria-label="title +">标题</section>',
      '</template>',
    ].join("\r\n")
    const diagnose = (text: string) => analyze({ mode: "frontend", path: "AccountCard.vue", source: text })
    const result = diagnose(source)
    expect(result).toMatchObject({
      success: false,
      syntax: { status: "passed" },
      templateSyntax: { status: "error", line: 5, column: 25, reason: "X_INVALID_EXPRESSION" },
    })
    expect(format(result)).toContain("line 5, column 25")
    expect(diagnose(source.replace('title +"', '(title as string)"'))).toMatchObject({
      success: true, syntax: { status: "passed" }, templateSyntax: { status: "passed" },
    })
  })

  test("checks nested tags, interpolation and template boundaries", () => {
    const diagnose = (source: string) => analyze({ mode: "frontend", path: "Example.vue", source })
    expect(diagnose("<template><div><span></div></template>").templateSyntax)
      .toEqual({ status: "error", line: 1, column: 16, reason: "X_MISSING_END_TAG" })
    expect(diagnose("<template>\n  {{ value\n</template>").templateSyntax)
      .toEqual({ status: "error", line: 2, column: 3, reason: "X_MISSING_INTERPOLATION_END" })
    expect(diagnose("<template>ready</template>\n<template>duplicate</template>").templateSyntax)
      .toEqual({ status: "error", line: 2, column: 1, reason: "SFC_DUPLICATE_TEMPLATE" })
    expect(diagnose("<template/><template>duplicate</template>").templateSyntax)
      .toEqual({ status: "error", line: 1, column: 12, reason: "SFC_DUPLICATE_TEMPLATE" })
    expect(diagnose("<template><template v-if=\"show\"><Widget /></template></template>").templateSyntax)
      .toEqual({ status: "passed" })
    expect(diagnose("<template><div></div>").templateSyntax)
      .toEqual({ status: "error", line: 1, column: 1, reason: "X_MISSING_END_TAG" })
  })

  test("does not read external templates, guess a preprocessor, or mark a truncated template complete", () => {
    const options = { mode: "frontend" as const, path: "Example.vue" }
    for (const source of [
      '<template src="./external.html" />',
      '<template lang="pug">p {{ example }}</template>',
    ]) {
      expect(analyze({ ...options, source })).toMatchObject({ success: false, templateSyntax: { status: "incomplete" } })
    }
    expect(analyze({ ...options, source: "<template><div", sourceTruncated: true }))
      .toMatchObject({ success: false, templateSyntax: { status: "incomplete" } })
    expect(analyze({ ...options, source: "<script>export default {}</script>" }).templateSyntax).toBeUndefined()
    expect(analyze({
      ...options, path: "page.html", source: "<template><div>{{ invalid + }}</div></template>",
    }).templateSyntax).toBeUndefined()
  })

  test("bounds source size and rejects empty input deterministically", () => {
    const report = analyze({ mode: "javascript", path: "large.js", source: "x".repeat(MAX_SOURCE_CHARS + 10) })
    expect(report.truncated).toBe(true)
    expect(report.textChars).toBe(MAX_SOURCE_CHARS)

    const empty = analyze({ mode: "javascript", path: "empty.js", source: "" })
    expect(empty).toMatchObject({ success: false, issues: [expect.objectContaining({ code: "empty_source" })] })
    expect(FrontendDiagnosis.Report).toBeDefined()
  })
})
