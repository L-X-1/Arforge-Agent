import { describe, expect, test } from "bun:test"
import { compactDefined, MAX_NATIVE_SERVER_URL_LENGTH, requireNativeStorePart, requireNativeStoreValue } from "./native-input"

describe("native input normalization", () => {
  test("removes omitted optional fields before native action hashing", () => {
    expect(
      compactDefined({
        multiple: false,
        title: "Choose a folder",
        defaultPath: undefined,
      }),
    ).toEqual({
      multiple: false,
      title: "Choose a folder",
    })
  })

  test("accepts the complete string domain used by AsyncStorage", () => {
    expect(requireNativeStoreValue("")).toBe("")
    expect(requireNativeStoreValue("value")).toBe("value")
  })

  test("rejects non-string and oversized store values", () => {
    expect(() => requireNativeStoreValue(undefined)).toThrow("Invalid store value")
    expect(() => requireNativeStoreValue("123", 2)).toThrow("Invalid store value")
  })

  test("bounds file names without rejecting scoped storage keys", () => {
    expect(requireNativeStorePart("store name", "arforge.global.dat")).toBe("arforge.global.dat")
    expect(requireNativeStorePart("store key", "session:fixture:prompt")).toBe("session:fixture:prompt")
    for (const value of ["../outside", "C:drive", ".", "..", "NUL", "con.dat", "trailing.", "a".repeat(257)]) {
      expect(() => requireNativeStorePart("store name", value)).toThrow("Invalid store name")
    }
  })

  test("accepts literal server-scoped keys without changing the file-name boundary", () => {
    for (const key of ["http://127.0.0.1:50065\0layout", "https://remote.example/v2\0permission", "ssh:build-host\0notification", "wsl:Ubuntu 中文\0layout.page"]) {
      expect(requireNativeStorePart("store key", key)).toBe(key)
      expect(() => requireNativeStorePart("store name", key)).toThrow("Invalid store name")
    }
    for (const key of ["http://127.0.0.1:50065/layout", "http://remote\0", "https://remote\0layout\0other", "https://remote\n\0layout"]) {
      expect(() => requireNativeStorePart("store key", key)).toThrow("Invalid store key")
    }
  })

  test("supports the native connection address limit in addition to the existing key limit", () => {
    const prefix = "https://remote.example/"
    const scope = prefix + "a".repeat(MAX_NATIVE_SERVER_URL_LENGTH - prefix.length)
    const key = "b".repeat(256)
    const scoped = `${scope}\0${key}`
    expect(requireNativeStorePart("store key", key)).toBe(key)
    expect(requireNativeStorePart("store key", scoped)).toBe(scoped)
    for (const invalid of [`${scope}a\0${key}`, `${scope}\0${key}b`, `${key}b`]) {
      expect(() => requireNativeStorePart("store key", invalid)).toThrow("Invalid store key")
    }
  })
})
