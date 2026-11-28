import { describe, expect, test } from "bun:test"
import type { SessionMessageInfo, SessionMessageToolStateCompleted } from "@arforge-ai/client/promise"
import { StructuredOutput } from "@arforge-ai/core/tool/structured-output"
import { isDirectShellToolForTurn, normalizeSessionMessages } from "./session-message"

describe("normalizeSessionMessages", () => {
  test("preserves structured native read output through history hydration", () => {
    const output = Array.from({ length: 41 }, (_, i) => `source line ${i + 1}`).join("\n")
    const metadata = { type: "text-page", content: output, mime: "text/plain", offset: 1, truncated: false }
    const source = [
      { id: "msg_user", type: "user", text: "inspect", time: { created: 1 } },
      {
        id: "msg_assistant",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        time: { created: 2, completed: 3 },
        content: [
          {
            type: "tool",
            id: "call_read",
            name: "read",
            time: { created: 2, completed: 3 },
            state: {
              status: "completed",
              input: { path: "source.txt" },
              content: [],
              structured: metadata,
            },
          },
        ],
      },
    ] satisfies SessionMessageInfo[]
    for (const messages of [source, JSON.parse(JSON.stringify(source)) as SessionMessageInfo[]]) {
      expect(normalizeSessionMessages("ses_1", messages).parts.get("msg_assistant")?.[0]).toMatchObject({
        id: "call_read",
        state: { status: "completed", output, metadata },
      })
    }
  })

  test("retains structured-only results without duplicating text or printing binary payloads", () => {
    const tool = (
      id: string,
      structured: SessionMessageToolStateCompleted["structured"],
      content: { type: "text"; text: string }[] = [],
    ) => ({
      type: "tool" as const,
      id,
      name: "read",
      time: { created: 2, completed: 3 },
      state: { status: "completed" as const, input: {}, content, structured },
    })
    const source = [
      { id: "msg_user", type: "user", text: "inspect", time: { created: 1 } },
      {
        id: "msg_assistant",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [
          tool("json", { entries: [{ path: "file.txt" }], truncated: false }),
          tool("text", { content: "metadata" }, [{ type: "text", text: "existing text" }]),
          tool("image", { encoding: "base64", mime: "image/png", content: "synthetic-binary" }),
          tool("empty", {}),
          tool("utf8", { encoding: "utf8", mime: "text/plain", content: "plain content" }),
          { ...tool("shell", { exit: 0, output: "actual stdout", truncated: false }, [{ type: "text", text: "Command exited with code 0." }]), name: "bash" },
        ],
        time: { created: 2, completed: 3 },
      },
    ] satisfies SessionMessageInfo[]
    const outputs = normalizeSessionMessages("ses_1", source)
      .parts.get("msg_assistant")
      ?.map((part) => (part.type === "tool" && part.state.status === "completed" ? part.state.output : undefined))
    expect(outputs).toEqual([
      JSON.stringify({ entries: [{ path: "file.txt" }], truncated: false }, null, 2),
      "existing text",
      "",
      "",
      "plain content",
      "actual stdout\n\nCommand exited with code 0.",
    ])
  })

  test("projects current turns into stable legacy rendering records", () => {
    const source = [
      { id: "msg_1", type: "agent-switched", agent: "build", time: { created: 1 } },
      {
        id: "msg_2",
        type: "model-switched",
        model: { id: "claude", providerID: "anthropic", variant: "high" },
        time: { created: 2 },
      },
      {
        id: "msg_3",
        type: "user",
        text: "inspect @src/client.ts",
        files: [
          {
            data: "aGVsbG8=",
            mime: "text/plain",
            name: "note.txt",
            source: { type: "inline" },
          },
          {
            data: "ZXhwb3J0IHt9",
            mime: "text/plain",
            name: "client.ts",
            source: { type: "inline" },
            mention: { text: "@src/client.ts", start: 8, end: 22 },
          },
        ],
        agents: [{ name: "review", mention: { text: "@review", start: 0, end: 7 } }],
        time: { created: 3 },
      },
      {
        id: "msg_4",
        type: "assistant",
        agent: "build",
        model: { id: "claude", providerID: "anthropic", variant: "high" },
        content: [
          { type: "reasoning", text: "Thinking", time: { created: 4, completed: 5 } },
          { type: "text", text: "Result" },
          {
            type: "tool",
            id: "call_1",
            name: "read",
            state: {
              status: "completed",
              input: { filePath: "note.txt" },
              structured: { title: "note.txt" },
              content: [{ type: "text", text: "hello" }],
            },
            time: { created: 5, ran: 6, completed: 7 },
          },
        ],
        cost: 0.1,
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 1, write: 0 } },
        time: { created: 4, completed: 7 },
      },
      {
        id: "msg_5",
        type: "compaction",
        status: "completed",
        reason: "auto",
        summary: "summary",
        recent: "recent",
        time: { created: 8 },
      },
    ] satisfies SessionMessageInfo[]

    const result = normalizeSessionMessages("ses_1", source)

    expect(result.messages).toHaveLength(2)
    expect(result.messages[0]).toMatchObject({
      id: "msg_3",
      role: "user",
      agent: "build",
      model: { providerID: "anthropic", modelID: "claude", variant: "high" },
    })
    expect(result.messages[1]).toMatchObject({ id: "msg_4", role: "assistant", parentID: "msg_3", cost: 0.1 })
    expect(result.parts.get("msg_3")?.map((part) => part.id)).toEqual([
      "msg_3:text:0",
      "msg_3:file:0",
      "msg_3:file:1",
      "msg_3:agent:0",
      "msg_5:compaction",
    ])
    expect(result.parts.get("msg_3")?.[2]).toMatchObject({
      type: "file",
      source: {
        type: "file",
        path: "src/client.ts",
        text: { value: "@src/client.ts", start: 8, end: 22 },
      },
    })
    expect(result.parts.get("msg_4")?.map((part) => part.id)).toEqual(["msg_4:reasoning:0", "msg_4:text:0", "call_1"])
    expect(result.parts.get("msg_4")?.[2]).toMatchObject({
      type: "tool",
      tool: "read",
      state: { status: "completed", output: "hello" },
    })
  })

  test("does not invent a parent for an assistant-only page", () => {
    const source = [
      {
        id: "msg_2",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "text", text: "orphan" }],
        time: { created: 2 },
      },
    ] satisfies SessionMessageInfo[]

    expect(normalizeSessionMessages("ses_1", source).messages).toEqual([])
  })

  test("renders validated structured output as the final answer when prose is absent", () => {
    const source = [
      { id: "msg_user", type: "user", text: "return JSON", time: { created: 1 } },
      {
        id: "msg_assistant",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [],
        structured: { answer: 42, note: "contains ``` safely" },
        time: { created: 2, completed: 3 },
      },
    ] as unknown as SessionMessageInfo[]

    const result = normalizeSessionMessages("ses_1", source)

    expect(result.parts.get("msg_assistant")).toEqual([
      expect.objectContaining({
        id: "msg_assistant:text:0",
        type: "text",
        synthetic: true,
        text: '````json\n{\n  "answer": 42,\n  "note": "contains ``` safely"\n}\n````',
      }),
    ])
  })

  test("does not duplicate structured output when the assistant already has prose", () => {
    const source = [
      { id: "msg_user", type: "user", text: "summarize", time: { created: 1 } },
      {
        id: "msg_assistant",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "text", text: "Human-readable result" }],
        structured: { answer: 42 },
        time: { created: 2, completed: 3 },
      },
    ] as unknown as SessionMessageInfo[]

    expect(normalizeSessionMessages("ses_1", source).parts.get("msg_assistant")).toEqual([
      expect.objectContaining({ type: "text", text: "Human-readable result", synthetic: undefined }),
    ])
  })

  test("keeps the bounded structured-output exhaustion message visible to the user", () => {
    const message = StructuredOutput.exhaustedMessage(1)
    const source = [
      { id: "msg_user", type: "user", text: "return JSON", time: { created: 1 } },
      {
        id: "msg_assistant",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [],
        finish: "error",
        error: { type: "unknown", message },
        time: { created: 2, completed: 3 },
      },
    ] as unknown as SessionMessageInfo[]

    const result = normalizeSessionMessages("ses_1", source)

    expect(result.messages.at(-1)).toMatchObject({
      role: "assistant",
      error: { name: "UnknownError", data: { message } },
    })
  })

  test("projects a marked provider interruption without relabeling an identical failure message", () => {
    const message = "Provider turn interrupted"
    const user = { id: "msg_user", type: "user", text: "hello", time: { created: 1 } }
    const assistant = {
      id: "msg_assistant",
      type: "assistant",
      agent: "build",
      model: { id: "model", providerID: "provider" },
      content: [{ type: "text", id: "text_1", text: "Partial answer" }],
      finish: "error",
      time: { created: 2, completed: 3 },
    }
    const project = (error: { type: "unknown"; message: string; interrupted?: true }) =>
      normalizeSessionMessages("ses_1", [user, { ...assistant, error }] as unknown as SessionMessageInfo[])

    const interrupted = project({ type: "unknown", message, interrupted: true })
    expect(interrupted.messages.at(-1)).toMatchObject({
      error: { name: "MessageAbortedError", data: { message } },
    })
    expect(interrupted.parts.get("msg_assistant")).toEqual([
      expect.objectContaining({ type: "text", text: "Partial answer" }),
    ])
    expect(project({ type: "unknown", message }).messages.at(-1)).toMatchObject({
      error: { name: "UnknownError", data: { message } },
    })
  })

  test("projects a current shell message into a renderable standalone turn", () => {
    const source = [
      {
        id: "msg_shell",
        type: "shell",
        shellID: "shell_1",
        command: "printf hello",
        status: "exited",
        exit: 0,
        output: { output: "hello", cursor: 5, size: 5, truncated: false },
        time: { created: 1, completed: 2 },
      },
    ] satisfies SessionMessageInfo[]

    const result = normalizeSessionMessages("ses_1", source)

    expect(result.messages).toEqual([
      expect.objectContaining({ id: "msg_shell", role: "user" }),
      expect.objectContaining({ id: "msg_shell:assistant", role: "assistant", parentID: "msg_shell" }),
    ])
    expect(result.parts.get("msg_shell")).toEqual([expect.objectContaining({ type: "text", text: "printf hello" })])
    expect(result.parts.get("msg_shell:assistant")).toEqual([
      expect.objectContaining({
        type: "tool",
        tool: "bash",
        state: expect.objectContaining({
          status: "completed",
          input: { command: "printf hello" },
          output: "hello",
          title: "Shell",
        }),
      }),
    ])
    const assistant = result.messages[1]
    const tool = result.parts.get(assistant.id)?.[0]
    if (assistant.role !== "assistant" || tool?.type !== "tool") throw new Error("Missing projected Shell tool")
    expect(isDirectShellToolForTurn(tool, assistant)).toBe(true)
    expect(isDirectShellToolForTurn({ ...tool, sessionID: "ses_other" }, assistant)).toBe(false)
    const compatibility = { ...assistant, id: "msg_shell_legacy", parentID: "msg_request" }
    const legacyTool = { ...tool, messageID: compatibility.id, callID: "shell:msg_request" }
    expect(isDirectShellToolForTurn(legacyTool, compatibility)).toBe(true)
    expect(isDirectShellToolForTurn({ ...legacyTool, callID: "model-tool-call" }, compatibility)).toBe(false)
  })

  test("adapts current edit fields for the legacy edit renderer", () => {
    const source = [
      { id: "msg_user", type: "user", text: "edit it", time: { created: 1 } },
      {
        id: "msg_assistant",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [
          {
            type: "tool",
            id: "call_edit",
            name: "edit",
            state: {
              status: "completed",
              input: { path: "/repo/README.md", oldString: "old", newString: "new" },
              content: [{ type: "text", text: "Edited file successfully" }],
              structured: {
                files: [
                  {
                    file: "README.md",
                    patch: "@@ -1 +1 @@\n-old\n+new",
                    additions: 1,
                    deletions: 1,
                    status: "modified",
                  },
                ],
                replacements: 1,
              },
            },
            time: { created: 2, ran: 3, completed: 4 },
          },
        ],
        time: { created: 2, completed: 4 },
      },
    ] satisfies SessionMessageInfo[]

    const result = normalizeSessionMessages("ses_1", source)

    expect(result.parts.get("msg_assistant")).toEqual([
      expect.objectContaining({
        type: "tool",
        tool: "edit",
        state: expect.objectContaining({
          status: "completed",
          input: expect.objectContaining({ path: "/repo/README.md", filePath: "/repo/README.md" }),
          metadata: expect.objectContaining({
            filediff: {
              file: "README.md",
              patch: "@@ -1 +1 @@\n-old\n+new",
              additions: 1,
              deletions: 1,
            },
          }),
        }),
      }),
    ])
  })
})
