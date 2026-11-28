import { afterEach, beforeAll, expect, mock, test } from "bun:test"
import { plugin } from "bun"
import { createRequire } from "node:module"
import { createComponent } from "solid-js"
import { createStore } from "solid-js/store"
import { render } from "solid-js/web"
import type { Mcp } from "@arforge-ai/schema/mcp"
import { createOperationsApiForServer } from "@/utils/server"

type Card = typeof import("./mcp-task-card").McpTaskCard
let TaskCard: Card
const disposals: (() => void)[] = []
const confirmations: { resolve: (answer: boolean) => void; current: () => boolean }[] = []
const location = { directory: "/owned", project: { id: "global", directory: "/owned" } }
const identity = { actionID: "act_fixture", sessionID: "ses_fixture" }
const revision = "b".repeat(64)
const form: Mcp.TaskInputRequest = {
  key: "a".repeat(64), message: "<img src=remote.txt> Enter your name",
  fields: [{ key: "name", label: "Name", required: true, kind: "text", max: 24 }],
}
const task = (state: Mcp.TaskState, patch: Partial<Mcp.TaskView> = {}): Mcp.TaskView => ({
  ...identity, server: "Owned MCP", tool: "Echo", state, canStop: state === "working" || state === "input_required",
  revision, ...patch,
})
const reply = (data: unknown) => Response.json({ data, location })
const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

beforeAll(async () => {
  const require = createRequire(import.meta.resolve("vite-plugin-solid"))
  const babel: {
    transformSync(source: string, options: Record<string, unknown>): { code?: string | null } | null
  } = require("@babel/core")
  const solid = require("babel-preset-solid")
  plugin({
    name: "mcp-task-card-dom",
    setup(build) {
      build.onLoad({ filter: /[\\/]packages[\\/](app|ui)[\\/]src[\\/].*\.tsx$/ }, async ({ path }) => {
        const result = babel.transformSync(await Bun.file(path).text(), {
          filename: path, configFile: false, babelrc: false, parserOpts: { plugins: ["typescript", "jsx"] },
          presets: [[solid.default ?? solid, { generate: "dom" }]],
        })
        if (!result?.code) throw new Error("Solid compilation failed")
        return { contents: result.code, loader: "ts" }
      })
    },
  })
  await mock.module("@/context/language", () => ({ useLanguage: () => ({ locale: () => "zh" }) }))
  await mock.module("@/components/confirm-action", () => ({
    useConfirmAction: () => (_: string, options: { isCurrent: () => boolean }) => new Promise<boolean>((resolve) => {
      confirmations.push({ resolve, current: options.isCurrent })
    }),
  }))
  TaskCard = (await import("./mcp-task-card")).McpTaskCard
})

afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose()
  document.body.replaceChildren()
  confirmations.length = 0
})

function mount(respond: (request: Request, body: unknown) => Response | Promise<Response>) {
  const requests: { request: Request; body: unknown }[] = []
  const api = createOperationsApiForServer({
    server: { url: "http://localhost:4096", username: "fixture", password: "fixture-only" },
    fetch: Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init)
      const body: unknown = request.method === "GET" ? undefined : await request.json()
      requests.push({ request, body })
      return respond(request, body)
    }, { preconnect: globalThis.fetch.preconnect }),
  }).mcp
  const [source, setSource] = createStore({ scope: "owner-a", statusRevision: 1 })
  const host = document.createElement("div")
  document.body.append(host)
  disposals.push(render(() => createComponent(TaskCard, {
    ...identity,
    get statusRevision() { return source.statusRevision },
    source: () => ({ scope: source.scope, location: { directory: location.directory }, api }),
  }), host))
  const button = (label: string) => {
    const found = [...host.querySelectorAll("button")].find((element) => element.textContent?.trim() === label)
    if (!found) throw new Error("Missing button: " + label)
    return found
  }
  const formNode = () => host.querySelector<HTMLFormElement>('[data-slot="mcp-task-form"]')
  const openForm = async () => {
    const opener = button("查看并填写")
    opener.focus()
    opener.click()
    await settle()
    return opener
  }
  const submit = () => formNode()?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
  const status = () => host.querySelector("strong[role=status]")?.textContent
  const posts = () => requests.filter(({ request }) => request.method === "POST")
  return { host, button, formNode, openForm, submit, status, requests, posts, setSource }
}

test("an authorized revision opens a bounded, keyboard-owned form and submits one typed response", async () => {
  let view = task("working")
  const f = mount((request) => request.method === "GET"
    ? reply({ ...view, taskId: "SYNTHETIC-PROVIDER-HANDLE" })
    : reply({ actionID: identity.actionID, state: "input-delivered" }))
  await settle()
  expect(f.status()).toBe("远程任务运行中")
  expect(f.requests).toHaveLength(1)
  view = task("input_required", { inputRequests: [form] })
  f.setSource("statusRevision", 2)
  await settle()
  expect(f.status()).toBe("等待你填写")
  expect(f.formNode()).toBeNull()
  expect(f.requests).toHaveLength(2)
  const opener = await f.openForm()
  const first = f.formNode()?.querySelector("input")
  if (!first) throw new Error("Input did not mount")
  expect(document.activeElement === first).toBe(true)
  expect(f.host.textContent).toContain("<img src=remote.txt>")
  expect(f.host.querySelector("img")).toBeNull()
  expect(f.host.innerHTML).not.toContain("SYNTHETIC-PROVIDER-HANDLE")
  first.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  await settle()
  expect(f.formNode()).toBeNull()
  expect(opener.isConnected).toBe(true)
  expect(document.activeElement === opener).toBe(true)
  expect(f.posts()).toHaveLength(0)

  await f.openForm()
  f.submit()
  expect(f.host.querySelector('[role="alert"]')?.textContent).toContain("请检查此项")
  expect(f.posts()).toHaveLength(0)
  const field = f.formNode()?.querySelector("input")
  if (!field) throw new Error("Input did not remount")
  field.value = "Alice"
  field.dispatchEvent(new Event("input", { bubbles: true }))
  f.submit()
  f.submit()
  await settle()
  expect(f.posts()).toHaveLength(1)
  expect(new URL(f.posts()[0].request.url).pathname).toBe(`/api/mcp/tasks/${identity.actionID}/input`)
  expect(new URL(f.posts()[0].request.url).searchParams.get("location[directory]")).toBe(location.directory)
  expect(f.posts()[0].body).toEqual({ revision, key: form.key, decision: "accept", values: { name: "Alice" } })
  expect(f.host.textContent).toContain("已提交，等待服务确认")
  expect(f.host.textContent).not.toContain("查看并填写")
  expect(f.requests).toHaveLength(4)
})

test("stop acknowledgement stays distinct from the eventual service result", async () => {
  let view = task("working")
  const f = mount((request) => request.method === "GET"
    ? reply(view) : reply({ actionID: identity.actionID, state: "stop-requested" }))
  await settle()
  f.button("请求远程停止").click()
  expect(f.posts()).toHaveLength(0)
  expect(confirmations[0].current()).toBe(true)
  confirmations[0].resolve(false)
  await settle()
  expect(f.posts()).toHaveLength(0)
  f.button("请求远程停止").click()
  confirmations[1].resolve(true)
  await settle()
  expect(f.posts()).toHaveLength(1)
  expect(f.posts()[0].body).toEqual({ revision })
  expect(f.status()).toBe("已请求停止")
  expect(f.host.textContent).not.toContain("服务确认已取消")
  view = task("completed")
  f.setSource("statusRevision", 2)
  await settle()
  expect(f.status()).toBe("已完成")
})

test("a retired read is aborted and an A–B–A response cannot overwrite the replacement", async () => {
  const old = Promise.withResolvers<Response>()
  let count = 0
  const f = mount(() => {
    count++
    if (count === 1) return old.promise
    return reply(count === 2 ? task("unknown", { server: "Owned B" }) : task("completed", { server: "New A" }))
  })
  await settle()
  f.setSource("scope", "owner-b")
  await settle()
  expect(f.requests[0].request.signal.aborted).toBe(true)
  expect(f.status()).toBe("结果待核对")
  f.setSource("scope", "owner-a")
  await settle()
  expect(f.status()).toBe("已完成")
  old.resolve(reply(task("input_required", { server: "Old A", inputRequests: [form] })))
  await settle()
  expect(f.host.textContent).not.toContain("Old A")
  expect(f.host.textContent).toContain("New A")
  expect(f.posts()).toHaveLength(0)
})

test("changed request shape retires a draft and unsupported requests show a usable explanation", async () => {
  let view = task("input_required", { inputRequests: [form] })
  const f = mount(() => reply(view))
  await settle()
  await f.openForm()
  const input = f.formNode()?.querySelector("input")
  if (!input) throw new Error("Input did not mount")
  input.value = "Stale draft"
  input.dispatchEvent(new Event("input", { bubbles: true }))
  view = task("input_required", { revision: "c".repeat(64), inputRequests: [{ ...form, message: "New request" }] })
  f.setSource("statusRevision", 2)
  await settle()
  expect(f.formNode()).toBeNull()
  expect(f.host.textContent).toContain("填写请求已更新")
  await f.openForm()
  expect(f.formNode()?.querySelector("input")?.value).toBe("")
  view = task("input_required")
  f.setSource("statusRevision", 3)
  await settle()
  expect(f.formNode()).toBeNull()
  expect(f.host.textContent).toContain("此请求需要在服务商处处理")
  expect(f.posts()).toHaveLength(0)
})

test("a late input receipt and retired confirmation cannot affect another scope", async () => {
  let view = task("input_required", { inputRequests: [form] })
  const submitted = Promise.withResolvers<Response>()
  const f = mount((request) => request.method === "GET" ? reply(view) : submitted.promise)
  await settle()
  f.button("请求远程停止").click()
  view = task("input_required", { server: "Owner B", inputRequests: [form] })
  f.setSource("scope", "owner-b")
  await settle()
  expect(confirmations[0].current()).toBe(false)
  confirmations[0].resolve(true)
  await settle()
  expect(f.posts()).toHaveLength(0)

  await f.openForm()
  f.button("拒绝填写").click()
  await settle()
  expect(f.posts()).toHaveLength(1)
  expect(f.host.textContent).toContain("正在等待权限确认或服务回复")
  expect(f.posts()[0].body).toEqual({ revision, key: form.key, decision: "decline" })
  view = task("completed", { server: "Replacement A" })
  f.setSource("scope", "owner-a")
  await settle()
  const replacementFocus = f.button("核对状态")
  replacementFocus.focus()
  const requestsBeforeReceipt = f.requests.length
  submitted.resolve(reply({ actionID: identity.actionID, state: "input-delivered" }))
  await settle()
  expect(f.host.textContent).toContain("Replacement A")
  expect(f.host.textContent).not.toContain("已提交")
  expect(document.activeElement === replacementFocus).toBe(true)
  expect(f.requests).toHaveLength(requestsBeforeReceipt)
})
