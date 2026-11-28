import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261127130631_evolution_candidate_inventory",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(
        `CREATE INDEX \`evolution_proposal_created_idx\` ON \`evolution_proposal\` (\`tenant_id\`,\`owner_user_id\`,\`time_created\`,\`id\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
