import { ScheduledPrompt } from "@arforge-ai/schema/scheduled-prompt"
import { Effect, Schema } from "effect"
import { CronSchedule } from "./cron"

export const Lifetime = 7 * 24 * 60 * 60 * 1_000
export const JitterRange = 30_000

export class InvalidTimezoneError extends Schema.TaggedErrorClass<InvalidTimezoneError>()(
  "ScheduledPrompt.InvalidTimezoneError",
  { timezone: Schema.String },
) {}

export function jitter(id: ScheduledPrompt.ID) {
  let hash = 2166136261
  for (const character of id) {
    hash ^= character.charCodeAt(0)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0) % JitterRange
}

export function validateTimezone(timezone: string | undefined) {
  if (timezone === undefined) return Effect.void
  return Effect.try({
    try: () => {
      // Some Intl implementations accept numeric offsets as well as named zones.
      const resolved = new Intl.DateTimeFormat("en", { timeZone: timezone }).resolvedOptions().timeZone
      if (!resolved || /^[+-]/.test(resolved)) throw new RangeError("Expected a named time zone")
    },
    catch: () => new InvalidTimezoneError({ timezone }),
  }).pipe(Effect.asVoid)
}

export function requireOccurrence(expression: ScheduledPrompt.Cron, after: number, horizon: number, timezone: string | undefined) {
  return findOccurrence(expression, after, horizon, timezone).pipe(
    Effect.flatMap((next) =>
      next === undefined
        ? new CronSchedule.InvalidCronError({
            expression,
            message: "Cron has no occurrence inside the seven-day schedule lifetime, including deterministic jitter.",
          })
        : Effect.succeed(next),
    ),
  )
}

export function nextRunWithinLifetime(
  expression: ScheduledPrompt.Cron, after: number, id: ScheduledPrompt.ID, expires: number, timezone: string | undefined,
) {
  const offset = jitter(id)
  return findOccurrence(expression, after, expires - offset, timezone).pipe(
    Effect.map((base) => base === undefined ? undefined : base + offset),
  )
}

function findOccurrence(expression: ScheduledPrompt.Cron, after: number, horizon: number, timezone: string | undefined) {
  return Effect.try({
    try: () => timezone === undefined
      ? CronSchedule.nextWithin(expression, after, horizon)
      : CronSchedule.nextInTimeZoneWithin(expression, after, timezone, horizon, "first"),
    catch: (error) =>
      error instanceof CronSchedule.InvalidCronError
        ? error
        : new CronSchedule.InvalidCronError({ expression, message: "Invalid cron expression." }),
  })
}
