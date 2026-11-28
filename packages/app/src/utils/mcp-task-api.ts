import { Schema } from "effect"
import { Location } from "@arforge-ai/schema/location"
import { Mcp } from "@arforge-ai/schema/mcp"
import type { Arforge } from "@arforge-ai/sdk-next/remote"

type Api = Pick<ReturnType<typeof Arforge.make>["mcp"], "taskStatus" | "submitTaskInput" | "stopTask">
const taskView = Schema.decodeUnknownSync(Schema.toCodecJson(Location.response(Mcp.TaskView)))
const taskReceipt = Schema.decodeUnknownSync(Schema.toCodecJson(Location.response(Mcp.TaskCommandReceipt)))

export function createMcpTaskApi(api: Api) {
  return {
    taskStatus: async (...args: Parameters<Api["taskStatus"]>) => taskView(await api.taskStatus(...args)),
    submitTaskInput: async (...args: Parameters<Api["submitTaskInput"]>) => taskReceipt(await api.submitTaskInput(...args)),
    stopTask: async (...args: Parameters<Api["stopTask"]>) => taskReceipt(await api.stopTask(...args)),
  }
}

export type McpTaskApi = ReturnType<typeof createMcpTaskApi>
