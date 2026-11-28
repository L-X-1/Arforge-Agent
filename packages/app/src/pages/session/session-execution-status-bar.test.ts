import { afterEach, beforeAll, expect, mock, spyOn, test } from "bun:test"
import { plugin } from "bun"
import { createRequire } from "node:module"
import { createComponent } from "solid-js"
import { createStore } from "solid-js/store"
import { render } from "solid-js/web"
import { buildExecutionTrace, type ExecutionTrace } from "./execution-trace-model"
import type { AssistantMessage, Message, Part } from "@arforge-ai/sdk/v2"

let StatusBar: typeof import("./session-execution-status-bar").SessionExecutionStatusBar
let dispose: (() => void) | undefined
let mount: HTMLDivElement | undefined

beforeAll(async () => {
  const require = createRequire(import.meta.resolve("vite-plugin-solid"))
  const babel: {
    transformSync(source: string, options: Record<string, unknown>): { code?: string | null } | null
  } = require("@babel/core")
  const solid = require("babel-preset-solid")
  plugin({
    name: "execution-status-bar-dom",
    setup(build) {
      build.onLoad({ filter: /[\\/]session-execution-status-bar\.tsx$/ }, async ({ path }) => {
        const result = babel.transformSync(await Bun.file(path).text(), {
          filename: path,
          configFile: false,
          babelrc: false,
          parserOpts: { plugins: ["typescript", "jsx"] },
          presets: [[solid.default ?? solid, { generate: "dom" }]],
        })
        if (!result?.code) throw new Error("Solid compilation failed")
        return { contents: result.code, loader: "ts" }
      })
    },
  })
  await mock.module("@/context/language", () => ({ useLanguage: () => ({ locale: () => "zh" }) }))
  await mock.module("@arforge-ai/ui/v2/icon", () => ({ Icon: () => null }))
  ;({ SessionExecutionStatusBar: StatusBar } = await import("./session-execution-status-bar"))
})

afterEach(() => {
  dispose?.()
  dispose = undefined
  mount?.remove()
  mock.restore()
})

const start = 1794585589369
// Keep browser timer signatures distinct from the Node/Bun global overloads.
const browserTimers: { setInterval(callback: () => void, delay?: number): number; clearInterval(id: number): void } =
  window
const user: Message = {
  id: "user",
  sessionID: "session",
  role: "user",
  agent: "build",
  time: { created: start },
  model: { providerID: "fixture", modelID: "model" },
}
const assistant: AssistantMessage = {
  id: "assistant",
  sessionID: "session",
  role: "assistant",
  parentID: "user",
  agent: "build",
  mode: "build",
  modelID: "model",
  providerID: "fixture",
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  path: { cwd: "/owned", root: "/owned" },
  time: { created: start + 2286 },
}
const reason: Part = {
  id: "reason",
  sessionID: "session",
  messageID: "assistant",
  type: "reasoning",
  text: "Analyze",
  time: { start: start + 2295, end: start + 2493 },
}
const answer: Part = { id: "answer", sessionID: "session", messageID: "assistant", type: "text", text: "Done" }
const trace = (done: boolean) =>
  buildExecutionTrace({
    messages: [
      user,
      done ? { ...assistant, finish: "stop", time: { ...assistant.time, completed: start + 3178 } } : assistant,
    ],
    status: { type: done ? "idle" : "busy" },
    parts: (id) => (id === assistant.id ? [reason, answer] : []),
  })
function show(initial: ExecutionTrace) {
  const [state, setState] = createStore({ trace: initial })
  mount = document.createElement("div")
  document.body.append(mount)
  dispose = render(
    () =>
      createComponent(StatusBar, {
        get trace() {
          return state.trace
        },
        evidence: { files: [], verifications: [], missingFileEvidence: false },
        label: "Execution",
        opened: false,
        onOpen() {},
      }),
    mount,
  )
  return (next: ExecutionTrace) => setState("trace", next)
}

test("rendered elapsed stays on user start, settles at 3 seconds and disposes its live clock", () => {
  let now = start + 2000
  spyOn(Date, "now").mockImplementation(() => now)
  const timers = new Map<number, () => void>()
  let nextID = 1
  spyOn(browserTimers, "setInterval").mockImplementation((callback) => {
    const id = nextID++
    timers.set(id, callback)
    return id
  })
  spyOn(browserTimers, "clearInterval").mockImplementation((id) => {
    timers.delete(id)
  })
  const update = show(trace(false))
  expect(mount!.textContent).toContain("2 秒")
  expect(timers.size).toBe(1)
  now = start + 3100
  for (const tick of timers.values()) tick()
  expect(mount!.textContent).toContain("3 秒")
  update(trace(true))
  expect(mount!.textContent).toContain("3 秒")
  expect(timers.size).toBe(0)
  now = start + 60000
  expect(mount!.textContent).toContain("3 秒")
  update({ ...trace(false), userMessageID: "next-user", startedAt: now - 1000 })
  expect(mount!.textContent).toContain("1 秒")
  dispose!()
  dispose = undefined
  expect(timers.size).toBe(0)
})

test("approval continues real elapsed time; idle without completion hides elapsed and clears timer", () => {
  spyOn(Date, "now").mockReturnValue(start + 8000)
  const interval = spyOn(browserTimers, "setInterval").mockReturnValue(42)
  const clear = spyOn(browserTimers, "clearInterval").mockImplementation(() => {})
  const update = show({ ...trace(false), status: "idle", phase: "approval" })
  expect(mount!.textContent).toContain("8 秒")
  expect(interval).toHaveBeenCalledTimes(1)
  update({ ...trace(false), status: "idle", phase: "incomplete" })
  expect(mount!.textContent).not.toContain("秒")
  expect(clear).toHaveBeenCalledWith(42)
  expect(interval).toHaveBeenCalledTimes(1)
})
