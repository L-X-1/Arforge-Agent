import { writeFile } from "node:fs/promises"
import { join } from "node:path"

export async function localModel(directory: string) {
  const model = { providerID: "test", id: "embedded" }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      const chunk = {
        id: "sdk-next-fixture",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { role: "assistant", content: "Fixture reply" }, finish_reason: "stop" }],
      }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  try {
    await writeFile(join(directory, "arforge.json"), JSON.stringify({
      provider: {
        test: {
          name: "Embedded fixture provider",
          npm: "@ai-sdk/openai-compatible",
          models: {
            embedded: { name: "Embedded fixture model", limit: { context: 100_000, output: 10_000 } },
          },
          options: { apiKey: "test-key", baseURL: server.url.href },
        },
      },
    }))
  } catch (error) {
    server.stop(true)
    throw error
  }
  return {
    model,
    [Symbol.dispose]() {
      server.stop(true)
    },
  }
}
