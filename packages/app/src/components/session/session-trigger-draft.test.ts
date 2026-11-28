import { expect, test } from "bun:test"
import { editableLocalTrigger } from "./session-trigger-draft"

test("loads only writable local trigger fields and preserves its chosen timezone and paused state", () => {
  expect(editableLocalTrigger({
    id: "sch_fixture", sessionID: "ses_fixture", name: "New York review", cron: "15 9 * * *",
    timezone: "America/New_York", prompt: "Review", recurring: false, enabled: false, durable: true,
    revision: 4, status: "scheduled", time: { nextRun: 1234 },
  })).toEqual({
    name: "New York review", cron: "15 9 * * *", timezone: "America/New_York",
    prompt: "Review", recurring: false, enabled: false,
  })
  expect(editableLocalTrigger({ name: "Existing schedule", timezone: undefined })).toEqual({ name: "Existing schedule" })
})
