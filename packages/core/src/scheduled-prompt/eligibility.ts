import type { ScheduledPrompt } from "@arforge-ai/schema/scheduled-prompt"

export function canRunScheduledPromptNow(status: ScheduledPrompt.Status) {
  return status === "scheduled" || status === "failed"
}

export function canRunMissedScheduledPrompt(status: ScheduledPrompt.Status, enabled: boolean) {
  return status === "missed" && enabled
}
