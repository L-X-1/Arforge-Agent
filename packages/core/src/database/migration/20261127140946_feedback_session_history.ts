import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261127140946_feedback_session_history",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(
        `CREATE INDEX \`feedback_session_owner_created_idx\` ON \`feedback\` (\`workspace_path\`,\`session_id\`,\`tenant_id\`,\`owner_user_id\`,\`time_created\`,\`id\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
