import { Schema } from "effect"
import { statics } from "./schema"

export const ProjectID = Schema.String.pipe(
  Schema.brand("Project.ID"),
  statics((schema) => ({
    global: schema.make("global"),
    isGlobal: (id: string) => id === "global" || /^global_[a-f0-9]{64}$/.test(id),
  })),
)
export type ProjectID = typeof ProjectID.Type
