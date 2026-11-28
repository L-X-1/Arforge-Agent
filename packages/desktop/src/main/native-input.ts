export function compactDefined<T extends Record<string, unknown>>(input: T): Partial<T> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as Partial<T>
}

export function requireNativeStoreValue(value: unknown, max = 512 * 1024): string {
  if (typeof value !== "string" || value.length > max) throw new TypeError("Invalid store value")
  return value
}

export const MAX_NATIVE_SERVER_URL_LENGTH = 2048
const MAX_STORE_PART_LENGTH = 256

export function requireNativeStorePart(name: "store name" | "store key", value: unknown): string {
  if (typeof value !== "string" || !value.length) throw new TypeError(`Invalid ${name}`)
  if (name === "store name") {
    if (value.length > MAX_STORE_PART_LENGTH || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value.endsWith(".") ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) throw new TypeError("Invalid store name")
    return value
  }
  if (value.length <= MAX_STORE_PART_LENGTH && /^[A-Za-z0-9._:-]+$/.test(value)) return value
  // electron-store uses literal property keys. Persist.serverGlobal uses the
  // App's server scope followed by a single NUL separator and a plain key.
  const separator = value.indexOf("\0")
  if (separator < 0 || separator > MAX_NATIVE_SERVER_URL_LENGTH || value.length - separator - 1 > MAX_STORE_PART_LENGTH ||
      !/^(?:https?:\/\/|ssh:|wsl:)[^\p{Cc}]+\0[A-Za-z0-9._:-]+$/u.test(value))
    throw new TypeError("Invalid store key")
  return value
}
