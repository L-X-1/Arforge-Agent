import { defaultTreeAdapter, html, parse, parseFragment, type DefaultTreeAdapterTypes } from "parse5"

type Element = DefaultTreeAdapterTypes.Element

/** Traverse authored elements with source offsets. Inert template contents live in a separate tree. */
export function htmlSourceElements(source: string, fragment = false): Element[] {
  const options = { sourceCodeLocationInfo: true }
  const root = fragment ? parseFragment(source, options) : parse(source, options)
  const pending = root.childNodes.slice().reverse()
  const elements: Element[] = []
  while (pending.length) {
    const node = pending.pop()!
    if (!defaultTreeAdapter.isElementNode(node)) continue
    if (node.namespaceURI === html.NS.HTML && node.sourceCodeLocation?.startTag && (node.parentNode === root || !fragment))
      elements.push(node)
    if (!fragment) {
      for (let index = node.childNodes.length - 1; index >= 0; index--) pending.push(node.childNodes[index]!)
    }
  }
  return elements.sort((a, b) => a.sourceCodeLocation!.startOffset - b.sourceCodeLocation!.startOffset)
}

export const htmlAttribute = (node: Element, name: string) =>
  node.attrs.find(item => item.name === name && item.namespace === undefined)?.value

const javascriptMime = /^(?:application\/(?:x-)?(?:javascript|ecmascript)|text\/(?:javascript(?:1\.[0-5])?|(?:x-)?(?:ecmascript|javascript)|jscript|livescript))$/

export function htmlScriptKind(element: Element): "classic" | "module" | "data" {
  const type = htmlAttribute(element, "type")?.trim().toLowerCase()
  if (type === "module") return "module"
  const language = htmlAttribute(element, "language")?.trim().toLowerCase()
  const mime = type ?? (language ? "text/" + language : "")
  return !mime || javascriptMime.test(mime) ? "classic" : "data"
}
