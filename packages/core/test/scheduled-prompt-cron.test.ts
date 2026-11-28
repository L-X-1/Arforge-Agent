import { describe, expect, test } from "bun:test"
import { ScheduledPromptV2 } from "@arforge-ai/core/scheduled-prompt"
import { CronSchedule } from "@arforge-ai/core/scheduled-prompt/cron"

const cron = ScheduledPromptV2.Cron.make

describe("ScheduledPrompt cron", () => {
  test("supports lists, ranges, steps, and Sunday aliases", () => {
    const parsed = CronSchedule.parse(cron("0,30 9-17/2 * * 0,7"))

    expect([...parsed.minute.values]).toEqual([0, 30])
    expect([...parsed.hour.values]).toEqual([9, 11, 13, 15, 17])
    expect([...parsed.dayOfWeek.values]).toEqual([0])
  })

  test("uses cron day-of-month/day-of-week OR semantics", () => {
    const parsed = CronSchedule.parse(cron("0 12 15 * 1"))

    expect(CronSchedule.matches(parsed, new Date(2026, 5, 15, 12, 0))).toBe(true)
    expect(CronSchedule.matches(parsed, new Date(2026, 6, 15, 12, 0))).toBe(true)
    expect(CronSchedule.matches(parsed, new Date(2026, 5, 16, 12, 0))).toBe(false)
  })

  test("does not treat a stepped wildcard as unrestricted", () => {
    const parsed = CronSchedule.parse(cron("0 12 */2 * 1"))

    expect(parsed.dayOfMonth.wildcard).toBe(false)
    expect(CronSchedule.matches(parsed, new Date(2026, 5, 9, 12, 0))).toBe(true)
    expect(CronSchedule.matches(parsed, new Date(2026, 5, 11, 12, 0))).toBe(true)
    expect(CronSchedule.matches(parsed, new Date(2026, 5, 10, 12, 0))).toBe(false)
  })

  test("finds the next local-time occurrence and rejects malformed fields", () => {
    const after = new Date(2026, 5, 1, 8, 59, 45).getTime()
    expect(CronSchedule.next(cron("0 9 * * *"), after)).toBe(new Date(2026, 5, 1, 9, 0, 0).getTime())

    expect(() => CronSchedule.parse(cron("60 * * * *"))).toThrow("minute must be between 0 and 59")
    expect(() => CronSchedule.parse(cron("* * *"))).toThrow("exactly five fields")
    expect(() => CronSchedule.parse(cron("* * * * */0"))).toThrow("step is outside")
  })

  test("finds occurrences in the persisted IANA timezone, independent of process timezone", () => {
    const after = Date.UTC(2026, 0, 1, 7, 59, 30)
    expect(CronSchedule.nextInTimeZone(cron("0 0 * * *"), after, "America/Los_Angeles")).toBe(
      Date.UTC(2026, 0, 1, 8, 0),
    )
    expect(() => CronSchedule.nextInTimeZone(cron("0 0 * * *"), after, "not/a-timezone")).toThrow("valid IANA timezone")
  })

  test("finds sparse monthly, annual and leap-day occurrences while honoring an explicit horizon", () => {
    const after = Date.UTC(2026, 10, 27, 8)
    const monthly = cron("0 9 15 * *")
    const december = Date.UTC(2026, 11, 15, 9)
    expect(CronSchedule.nextInTimeZone(monthly, after, "UTC")).toBe(december)
    expect(CronSchedule.nextInTimeZone(monthly, after, "UTC", december)).toBe(december)
    expect(() => CronSchedule.nextInTimeZone(monthly, after, "UTC", december - 1)).toThrow("no occurrence")
    expect(CronSchedule.nextInTimeZone(cron("0 0 1 1 *"), after, "UTC")).toBe(Date.UTC(2027, 0, 1))
    expect(CronSchedule.nextInTimeZone(cron("0 0 29 2 *"), Date.UTC(2096, 1, 29), "UTC")).toBe(Date.UTC(2104, 1, 29))
    expect(() => CronSchedule.nextInTimeZone(cron("0 0 31 2 *"), after, "UTC")).toThrow("no occurrence")
    expect(() => CronSchedule.next(monthly, new Date(2026, 10, 27, 8).getTime())).toThrow("seven-day")
  })

  test("preserves zoned day OR, skipped spring minutes, and both autumn occurrences", () => {
    const sunday = Date.UTC(2026, 10, 29, 9, 59)
    expect(CronSchedule.nextInTimeZone(cron("0 0 15 * 1"), sunday, "Pacific/Kiritimati")).toBe(sunday + 60_000)

    const zone = "America/New_York"
    expect(CronSchedule.nextInTimeZone(cron("30 2 * * *"), Date.UTC(2026, 2, 7, 7, 30), zone)).toBe(
      Date.UTC(2026, 2, 9, 6, 30),
    )
    const first = Date.UTC(2026, 10, 1, 5, 30)
    const second = Date.UTC(2026, 10, 1, 6, 30)
    expect(CronSchedule.nextInTimeZone(cron("30 1 * * *"), first - 1, zone)).toBe(first)
    expect(CronSchedule.nextInTimeZone(cron("30 1 * * *"), first, zone)).toBe(second)
  })

  test("explicitly zoned prompts skip the spring gap and the later autumn fold", () => {
    const find = (expression: string, after: number, horizon: number) =>
      CronSchedule.nextInTimeZoneWithin(cron(expression), after, "America/New_York", horizon, "first")
    const first = Date.UTC(2026, 10, 1, 5, 30)
    const repeated = Date.UTC(2026, 10, 1, 6, 30)
    const nextDay = Date.UTC(2026, 10, 2, 6, 30)
    expect(find("30 1 * * *", first - 1, first)).toBe(first)
    expect(find("30 1 * * *", first, repeated)).toBeUndefined()
    expect(find("30 1 * * *", first, nextDay)).toBe(nextDay)
    expect(find("30 1 * * *", first + 30 * 60_000, nextDay)).toBe(nextDay)
    expect(find("30 2 * * *", Date.UTC(2027, 2, 14, 5), Date.UTC(2027, 2, 15, 6, 30))).toBe(
      Date.UTC(2027, 2, 15, 6, 30),
    )
  })
})
