import { expect, test } from "bun:test"
import { loadSettingsPanel, saveSettingsDialogRecovery, SettingsModuleLoadFailure, takeSettingsDialogRecovery } from "./settings-dialog-context"

const source = { route: "/server/c2lkZWNhcg/session/ses_owned", server: "sidecar", principal: "account-a", sessionScoped: true }

function storage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
}

test("session modal recovery is consumed only by its own presentation", () => {
  const store = storage()
  saveSettingsDialogRecovery(source, "session-automation", store)
  expect(takeSettingsDialogRecovery({ ...source, sessionScoped: false }, store)).toBeUndefined()
  expect(takeSettingsDialogRecovery(source, store)).toEqual({ tab: "session-automation", presentation: "dialog" })
  expect(takeSettingsDialogRecovery(source, store)).toBeUndefined()
})

test("modal recovery discards requests from a different route, server or principal", () => {
  const store = storage()
  for (const change of [{ route: "/" }, { server: "remote" }, { server: undefined }, { principal: "account-b" }]) {
    saveSettingsDialogRecovery(source, "session-automation", store)
    expect(takeSettingsDialogRecovery({ ...source, ...change }, store)).toBeUndefined()
    expect(takeSettingsDialogRecovery(source, store)).toBeUndefined()
  }
})

test("a failed reload can clear only its own pending restore", () => {
  const store = storage()
  const clearPrior = saveSettingsDialogRecovery(source, "session-automation", store)
  saveSettingsDialogRecovery(source, "session-team", store)
  clearPrior()
  expect(takeSettingsDialogRecovery(source, store)).toEqual({ tab: "session-team", presentation: "dialog" })
  const clearOwn = saveSettingsDialogRecovery(source, "session-team", store)
  clearOwn()
  expect(takeSettingsDialogRecovery(source, store)).toBeUndefined()
})

test("a session drawer waits for its workspace and restores as a drawer once", () => {
  const store = storage()
  saveSettingsDialogRecovery({ ...source, presentation: "drawer" }, "session-goal-task", store)
  expect(takeSettingsDialogRecovery({ ...source, sessionScoped: false, drawerReady: false }, store)).toBeUndefined()
  expect(takeSettingsDialogRecovery({ ...source, drawerReady: false }, store)).toBeUndefined()
  expect(takeSettingsDialogRecovery({ ...source, drawerReady: true }, store)).toEqual({
    tab: "session-goal-task",
    presentation: "drawer",
  })
  expect(takeSettingsDialogRecovery({ ...source, drawerReady: true }, store)).toBeUndefined()
})

test("only recognized import failures request a new document", async () => {
  const message = "Failed to fetch dynamically imported module: /assets/settings.js"
  const importError = new TypeError(message)
  const rejected: unknown = await loadSettingsPanel(() => Promise.reject(importError)).catch((error) => error)
  expect(rejected).toBeInstanceOf(SettingsModuleLoadFailure)
  const renderError = new Error(message)
  expect(renderError).not.toBeInstanceOf(SettingsModuleLoadFailure)
  const ordinaryError = new Error("Panel initialization failed")
  try {
    await loadSettingsPanel(() => Promise.reject(ordinaryError))
    throw new Error("Import should have rejected")
  } catch (error) {
    expect(error).toBe(ordinaryError)
  }
  expect(await loadSettingsPanel(async () => "ready")).toBe("ready")
})
