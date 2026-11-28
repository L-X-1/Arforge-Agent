import { expect, mock, test } from "bun:test"
import { plugin } from "bun"
import { createRequire } from "node:module"
import { createComponent, createContext, createEffect, onCleanup, useContext, type ParentProps } from "solid-js"
import { createStore } from "solid-js/store"
import type { Platform } from "./context/platform"

test("real Web entry restores A after B without sharing persisted titles or drafts", async () => {
  ;(window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL("http://principal.test")
  const context = createContext<Platform>()
  mock.module("@/context/platform", () => ({
    usePlatform: () => useContext(context)!,
    PlatformProvider: (props: ParentProps<{ value: Platform }>) =>
      createComponent(context.Provider, {
        get value() {
          return props.value
        },
        get children() {
          return props.children
        },
      }),
  }))
  const { Persist, persisted } = await import("./utils/persist")
  let current:
    | { title: string; draft: string; scope?: string; write: (title: string, draft: string) => void }
    | undefined
  const seen: { title: string; draft: string; scope?: string }[] = []
  mock.module("@/app", () => ({
    AppBaseProviders: (props: ParentProps) => props.children,
    AppInterface: () => {
      const platform = useContext(context)!
      const [tabs, setTabs] = persisted(Persist.window("tabs.info"), createStore({ title: "" }))
      const [draft, setDraft] = persisted(Persist.draft("same-draft", "prompt"), createStore({ text: "" }))
      const value = {
        get title() {
          return tabs.title
        },
        get draft() {
          return draft.text
        },
        scope: platform.persistenceScope,
        write(title: string, text: string) {
          setTabs("title", title)
          setDraft("text", text)
        },
      }
      current = value
      seen.push({ title: value.title, draft: value.draft, scope: value.scope })
      const node = document.createElement("section")
      node.dataset.testid = "workspace"
      createEffect(() => {
        node.textContent = `${tabs.title}|${draft.text}`
      })
      onCleanup(() => {
        if (current === value) current = undefined
      })
      return node
    },
  }))
  mock.module("@/components/private-login", () => ({
    PrivateLogin: (props: { onAuthenticated: () => void }) => {
      const button = document.createElement("button")
      button.dataset.testid = "login"
      button.onclick = props.onAuthenticated
      return button
    },
  }))
  mock.module("./components/web-session-actions", () => ({ WebSessionActionsOwner: () => null }))
  mock.module("@/utils/notification-click", () => ({ handleNotificationClick: () => undefined }))
  mock.module("@/utils/server", () => ({ authFromToken: () => undefined }))
  mock.module("./context/server", () => ({
    ServerConnection: {
      Key: { make: (key: string) => key },
      key: (server: { http: { url: string } }) => server.http.url,
    },
  }))
  const require = createRequire(import.meta.resolve("vite-plugin-solid"))
  const babel = require("@babel/core")
  const solid = require("babel-preset-solid")
  plugin({
    name: "web-entry-principal-dom",
    setup(build) {
      build.onLoad({ filter: /[\\/]entry\.tsx$/ }, async ({ path }) => {
        const result = babel.transformSync(
          (await Bun.file(path).text()).replaceAll("import.meta.env", "({ DEV: false })"),
          {
            filename: path,
            configFile: false,
            babelrc: false,
            parserOpts: { plugins: ["typescript", "jsx"] },
            presets: [[solid.default ?? solid, { generate: "dom" }]],
          },
        )
        return { contents: result.code, loader: "ts" }
      })
    },
  })
  const a = { user: { id: "account-A" }, tenant: { id: "tenant-A" } }
  const b = { user: { id: "account-B" }, tenant: { id: "tenant-B" } }
  let account: typeof a | undefined = a
  const originalFetch = globalThis.fetch
  globalThis.fetch = mock(async () =>
    Response.json({ mode: "users", sessionRequired: true, authenticated: !!account, ...account }),
  ) as unknown as typeof fetch
  const root = document.createElement("div")
  root.id = "root"
  document.body.append(root)
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0))
  }
  const focus = async () => {
    window.dispatchEvent(new Event("focus"))
    await settle()
  }
  const login = async () => {
    root.querySelector<HTMLButtonElement>('[data-testid="login"]')!.click()
    await settle()
  }
  try {
    await import("./entry")
    await settle()
    expect(current?.scope).toBe(JSON.stringify([location.origin, "tenant-A", "account-A"]))
    current!.write("PRIVATE_SESSION_A", "PRIVATE_DRAFT_A")
    account = b
    await focus()
    expect(current).toBeUndefined()
    expect(root.textContent).not.toContain("PRIVATE_SESSION_A")
    await login()
    expect(current?.scope).toBe(JSON.stringify([location.origin, "tenant-B", "account-B"]))
    expect(current?.title).toBe("")
    expect(current?.draft).toBe("")
    current!.write("PRIVATE_SESSION_B", "PRIVATE_DRAFT_B")
    account = a
    await focus()
    expect(current).toBeUndefined()
    await login()
    expect(current?.title).toBe("PRIVATE_SESSION_A")
    expect(current?.draft).toBe("PRIVATE_DRAFT_A")
    account = undefined
    await focus()
    expect(current).toBeUndefined()
    account = a
    await login()
    expect(current?.title).toBe("PRIVATE_SESSION_A")
    expect(current?.draft).toBe("PRIVATE_DRAFT_A")
    expect(
      seen.filter((value) => value.scope?.includes("account-B")).every((value) => !value.title && !value.draft),
    ).toBe(true)
    // An authenticated response without the real users-mode principal stays gated.
    account = undefined
    await focus()
    globalThis.fetch = mock(async () =>
      Response.json({ mode: "users", sessionRequired: true, authenticated: true }),
    ) as unknown as typeof fetch
    await login()
    expect(current).toBeUndefined()
  } finally {
    globalThis.fetch = originalFetch
    root.remove()
    mock.restore()
  }
})
