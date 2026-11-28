import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261127133901_scheduled_prompt_timezone",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`scheduled_prompt\` ADD \`timezone\` text;`)
    })
  },
} satisfies DatabaseMigration.Migration
