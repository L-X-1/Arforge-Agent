import { createHash } from "node:crypto"
import { canonicalJson } from "./canonical-json"

export { canonicalJson } from "./canonical-json"

export const canonicalHash = (value: unknown): string | undefined => {
  const json = canonicalJson(value)
  if (json === undefined) return undefined
  return createHash("sha256").update(json).digest("hex")
}
