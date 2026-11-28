import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261127115747_session_checkpoint_queue_boundary",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_checkpoint\` ADD \`queue_sequence\` integer;`)
    })
  },
} satisfies DatabaseMigration.Migration
