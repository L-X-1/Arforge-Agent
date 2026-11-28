import { Schema } from "effect"
import { Location } from "@arforge-ai/schema/location"
import { Mcp } from "@arforge-ai/schema/mcp"
import type { Arforge } from "@arforge-ai/sdk-next/remote"

type Api = ReturnType<typeof Arforge.make>["mcp"]
const decodeCatalog = Schema.decodeUnknownSync(Schema.toCodecJson(Location.response(Mcp.SkillCatalog)))
const decodePreview = Schema.decodeUnknownSync(Schema.toCodecJson(Location.response(Mcp.SkillPreview)))

export function createMcpSkillsApi(api: Pick<Api, "listSkills" | "previewSkill">) {
  return {
    listSkills: async (...args: Parameters<Api["listSkills"]>) => decodeCatalog(await api.listSkills(...args)),
    previewSkill: async (...args: Parameters<Api["previewSkill"]>) => decodePreview(await api.previewSkill(...args)),
  }
}
