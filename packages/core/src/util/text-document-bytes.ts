import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"
import type { TextDocument } from "@arforge-ai/schema/text-document"

export function encodeTextDocument(text: string, format: Pick<TextDocument.Info, "bom" | "lineEnding">) {
  const source = format.lineEnding === "crlf" ? text.replaceAll("\n", "\r\n") : text
  return new TextEncoder().encode((format.bom ? "\uFEFF" : "") + source)
}

export function textDocumentVersion(bytes: Uint8Array) {
  return bytesToHex(sha256(bytes))
}
