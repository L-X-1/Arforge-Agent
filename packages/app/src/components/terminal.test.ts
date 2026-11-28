import { afterEach, beforeAll, expect, mock, test } from "bun:test"
import { plugin } from "bun"
import { createRequire } from "node:module"
import { createComponent, createRoot } from "solid-js"
import { render } from "solid-js/web"
import type { DirectorySDK } from "@/context/sdk"
import { ServerScope } from "@/utils/server-scope"

let Terminal: typeof import("./terminal").Terminal
let createSession: typeof import("@/context/terminal").createWorkspaceTerminalSession
let session: ReturnType<typeof createSession>
let source: ReturnType<typeof makeSDK>
const disposals: VoidFunction[] = []
const toast = mock((_message: unknown) => {})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function makeSDK() {
  const pty = {
    create: async () => ({ data: { id: "one" } }),
    update: mock(async (_input: unknown) => ({ data: {} })),
    remove: mock(async () => ({ data: true })),
    connectToken: async () => ({ data: { ticket: "owned-ticket" } }),
  }
  return {
    url: "http://localhost:4096", directory: "/repo", protocol: Promise.resolve<"v1" | "v2">("v2"),
    connectionGeneration: () => 0,
    api: { pty }, client: { pty }, event: { on: () => () => undefined },
  }
}

// Ghostty/WASM is the external boundary; Solid, the component and workspace owner are real.
class FakeTerminal {
  static last: FakeTerminal
  rows = 24
  cols = 80
  options = { cursorBlink: true }
  textarea = document.createElement("textarea")
  selection = ""
  keyboard?: (event: KeyboardEvent) => boolean
  resize?: (size: { cols: number; rows: number }) => void
  constructor() { FakeTerminal.last = this }
  loadAddon() {}
  open(container: HTMLElement) { container.append(this.textarea) }
  focus() {}
  blur() {}
  dispose() {}
  attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) { this.keyboard = handler }
  getSelection() { return this.selection }
  onResize(fn: NonNullable<FakeTerminal["resize"]>) { this.resize = fn; return { dispose: () => { this.resize = undefined } } }
  onData() { return { dispose() {} } }
  onKey() { return { dispose() {} } }
  write(_data: string, done?: VoidFunction) { done?.() }
  getViewportY() { return 7 }
  getMode() { return false }
  setOption() {}
}

class FakeSocket extends EventTarget {
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  readyState = 0
  close() { this.readyState = 3 }
}

beforeAll(async () => {
  const require = createRequire(import.meta.resolve("vite-plugin-solid"))
  const babel: { transformSync(source: string, options: Record<string, unknown>): { code?: string | null } | null } = require("@babel/core")
  const solid = require("babel-preset-solid")
  plugin({ name: "terminal-lifetime-dom", setup(build) {
    build.onLoad({ filter: /[\\/]packages[\\/]app[\\/]src[\\/]components[\\/]terminal\.tsx$/ }, async ({ path }) => {
      const result = babel.transformSync(await Bun.file(path).text(), {
        filename: path, configFile: false, babelrc: false,
        parserOpts: { plugins: ["typescript", "jsx"] }, presets: [[solid.default ?? solid, { generate: "dom" }]],
      })
      if (!result?.code) throw new Error("Terminal Solid compilation failed")
      return { contents: result.code, loader: "ts" }
    })
  } })
  await mock.module("@solidjs/router", () => ({ useParams: () => ({}), useLocation: () => ({}), useNavigate: () => () => undefined }))
  await mock.module("@arforge-ai/ui/context", () => ({ createSimpleContext: () => ({ use: () => undefined, provider: () => undefined }) }))
  const persistence = await import("@/utils/persist")
  await mock.module("@/utils/persist", () => ({
    ...persistence,
    persisted: (_target: unknown, store: readonly [unknown, unknown]) => [store[0], store[1], undefined, () => true],
  }))
  await mock.module("@/context/sdk", () => ({ useSDK: () => () => source }))
  const context = await import("@/context/terminal")
  createSession = context.createWorkspaceTerminalSession
  await mock.module("@/context/terminal", () => ({ ...context, useTerminal: () => ({ bind: () => session }) }))
  await mock.module("@/context/server-sdk", () => ({ useServerSDK: () => () => ({ server: { type: "http" } }) }))
  await mock.module("@/context/platform", () => ({ usePlatform: () => ({}) }))
  await mock.module("@/context/language", () => ({ useLanguage: () => ({ t: (key: string) => key }) }))
  await mock.module("@/utils/toast", () => ({ showToast: toast }))
  await mock.module("@/context/command", () => ({ matchKeybind: () => false, parseKeybind: () => [] }))
  await mock.module("@/context/settings", () => ({
    useSettings: () => ({ general: { newLayoutDesigns: () => false }, appearance: { terminalFont: () => "mono" } }),
    terminalFontFamily: (font: string) => font,
  }))
  await mock.module("@arforge-ai/ui/theme/context", () => ({ useTheme: () => ({ mode: () => "dark", themes: () => ({}), themeId: () => "default" }) }))
  await mock.module("@/addons/serialize", () => ({ SerializeAddon: class { serialize() { return "serialized viewport" } } }))
  await mock.module("ghostty-web", () => ({
    Ghostty: { load: async () => ({}) }, Terminal: FakeTerminal,
    FitAddon: class { fit() {} observeResize() {} dispose() {} },
  }))
  Terminal = (await import("./terminal")).Terminal
})

afterEach(() => {
  for (const dispose of disposals.splice(0).reverse()) dispose()
  document.body.replaceChildren()
  mock.restore()
})

const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise<void>((done) => setTimeout(done, 0))
}

async function mount() {
  const socket = globalThis.WebSocket
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
  disposals.push(() => { globalThis.WebSocket = socket })
  source = makeSDK()
  session = createRoot((dispose) => {
    disposals.push(dispose)
    return createSession(source as unknown as DirectorySDK, "/repo", ServerScope.local)
  })
  await session.new()
  const host = document.createElement("div")
  document.body.append(host)
  const cleanup = mock((pty: Parameters<typeof session.update>[0]) => { void session.update(pty) })
  const dispose = render(() => createComponent(Terminal, { pty: session.all()[0], onCleanup: cleanup }), host)
  disposals.push(dispose)
  await settle()
  expect(host.querySelector("textarea")).not.toBeNull()
  return { dispose, cleanup, sdk: source, term: FakeTerminal.last }
}

test("terminal copy only writes a selected snapshot and retires pending failure on unmount", async () => {
  const fixture = await mount()
  const exec = Object.getOwnPropertyDescriptor(document, "execCommand")
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard")
  const pending = deferred<void>()
  const legacyCopy = mock(() => { throw new Error("Selection copy refused") })
  const writeText = mock((_text: string) => pending.promise)
  Object.defineProperty(document, "execCommand", { configurable: true, value: legacyCopy })
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
  disposals.push(() => {
    if (exec) Object.defineProperty(document, "execCommand", exec)
    else Reflect.deleteProperty(document, "execCommand")
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard)
    else Reflect.deleteProperty(navigator, "clipboard")
  })
  toast.mockClear()
  const press = () => fixture.term.keyboard?.(new KeyboardEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true }))
  fixture.term.textarea.focus()
  expect(press()).toBe(true)
  expect(legacyCopy).not.toHaveBeenCalled()
  expect(writeText).not.toHaveBeenCalled()
  const selection = "Terminal output\r\n中文"
  fixture.term.selection = selection
  expect(press()).toBe(true)
  expect(press()).toBe(true)
  expect(legacyCopy).toHaveBeenCalledTimes(1)
  expect(writeText).toHaveBeenCalledTimes(1)
  expect(writeText).toHaveBeenCalledWith(selection)
  fixture.dispose()
  pending.reject(new Error("Clipboard refused"))
  await settle()
  expect(toast).not.toHaveBeenCalled()
})

test("live resize and ordinary unmount retain serialized viewport and send legal updates", async () => {
  const fixture = await mount()
  expect(fixture.sdk.api.pty.update).toHaveBeenCalledWith({ ptyID: "one", location: { directory: "/repo" }, size: { cols: 80, rows: 24 } })
  fixture.term.cols = 100
  fixture.term.resize?.({ cols: 100, rows: 24 })
  await new Promise((done) => setTimeout(done, 120))
  expect(fixture.sdk.api.pty.update).toHaveBeenCalledWith({ ptyID: "one", location: { directory: "/repo" }, size: { cols: 100, rows: 24 } })
  fixture.dispose()
  await settle()
  expect(fixture.cleanup).toHaveBeenCalledTimes(1)
  expect(session.all()[0]).toMatchObject({ buffer: "serialized viewport", cursor: 0, cols: 100, rows: 24, scrollY: 7 })
  expect(fixture.sdk.api.pty.update).toHaveBeenCalledTimes(3)
})

test("a deferred resize cannot PUT after component disposal, while cleanup still persists", async () => {
  const fixture = await mount()
  const protocol = deferred<"v1" | "v2">()
  fixture.sdk.protocol = protocol.promise
  fixture.term.cols = 100
  fixture.term.resize?.({ cols: 100, rows: 24 })
  await new Promise((done) => setTimeout(done, 120))
  fixture.dispose()
  protocol.resolve("v2")
  await settle()
  expect(session.all()[0]).toMatchObject({ buffer: "serialized viewport", cols: 100, scrollY: 7 })
  // Initial fit + legal cleanup; the retired component's direct resize is suppressed.
  expect(fixture.sdk.api.pty.update).toHaveBeenCalledTimes(2)
})

test("protocol-delayed resize cannot cross an SDK replacement", async () => {
  const fixture = await mount()
  const protocol = deferred<"v1" | "v2">()
  fixture.sdk.protocol = protocol.promise
  fixture.term.resize?.({ cols: 100, rows: 24 })
  await new Promise((done) => setTimeout(done, 120))
  source = makeSDK()
  protocol.resolve("v2")
  await settle()
  expect(fixture.sdk.api.pty.update).toHaveBeenCalledTimes(1)
  expect(source.api.pty.update).toHaveBeenCalledTimes(0)
})

test("close invalidates delayed resize; failed close permits the same size to be sent again", async () => {
  const fixture = await mount()
  const protocol = deferred<"v1" | "v2">()
  fixture.sdk.protocol = protocol.promise
  fixture.term.resize?.({ cols: 100, rows: 24 })
  await new Promise((done) => setTimeout(done, 120))
  fixture.sdk.api.pty.remove.mockImplementationOnce(async () => { throw new Error("close rejected") })
  fixture.sdk.protocol = Promise.resolve("v2")
  await session.close("one")
  expect(session.pending("close", "one")).toBe(false)
  protocol.resolve("v2")
  await settle()
  expect(fixture.sdk.api.pty.update).toHaveBeenCalledTimes(1)
  fixture.term.resize?.({ cols: 100, rows: 24 })
  await settle()
  expect(fixture.sdk.api.pty.update).toHaveBeenCalledTimes(2)
  expect(fixture.sdk.api.pty.update).toHaveBeenLastCalledWith({ ptyID: "one", location: { directory: "/repo" }, size: { cols: 100, rows: 24 } })
})
