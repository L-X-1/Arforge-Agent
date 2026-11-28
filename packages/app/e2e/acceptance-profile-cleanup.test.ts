import { expect, test } from "bun:test"
import { rejects } from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { finishAcceptance, ownAcceptanceChild, stopAcceptanceChild } from "./acceptance-profile-cleanup"

test("desktop acceptance removes its own profile on success and setup failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "arforge-acceptance-cleanup-test-"))
  try {
    await writeFile(join(root, "unrelated.txt"), "keep")
    const profile = join(root, "profile")
    await mkdir(profile)
    const stopped: string[] = []
    await finishAcceptance(profile, [
      async () => {
        expect(await readdir(profile)).toEqual([])
        stopped.push("desktop")
      },
      () => { stopped.push("fixture server") },
    ])
    expect(stopped.toSorted()).toEqual(["desktop", "fixture server"])
    expect(await readdir(root)).toEqual(["unrelated.txt"])

    const setupError = new Error("simulated partial fixture setup")
    const run = async () => {
      try {
        await mkdir(profile)
        await writeFile(join(profile, "partial.db"), "fixture data")
        throw setupError
      } finally {
        await finishAcceptance(profile, [], setupError)
      }
    }
    await rejects(run(), (error) => error === setupError)
    expect(await readdir(root)).toEqual(["unrelated.txt"])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a failed owned process shutdown reports both failures and leaves the live profile available", async () => {
  const profile = await mkdtemp(join(tmpdir(), "arforge-acceptance-live-profile-test-"))
  try {
    const primary = new Error("fixture failed")
    const shutdown = new Error("owned desktop still running")
    try {
      await finishAcceptance(profile, [() => { throw shutdown }], primary)
      throw new Error("cleanup unexpectedly succeeded")
    } catch (error) {
      if (!(error instanceof AggregateError)) throw error
      expect(error.errors).toEqual([primary, shutdown])
    }
    expect(await readdir(profile)).toEqual([])
  } finally {
    await rm(profile, { recursive: true, force: true })
  }
})

test("desktop cleanup owns the child before readiness and handles exited and failed launches", async () => {
  const profile = await mkdtemp(join(tmpdir(), "arforge-acceptance-child-test-"))
  const shutdown: Array<() => Promise<void>> = []
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true })
  let closed = false
  try {
    await ownAcceptanceChild(child, shutdown, () => { closed = true })
    expect(shutdown).toHaveLength(1)

    const exited = spawn(process.execPath, ["-e", "process.exit(17)"], { windowsHide: true })
    const observedExit = once(exited, "exit")
    await ownAcceptanceChild(exited, shutdown)
    await observedExit
    await stopAcceptanceChild(exited)
    expect(exited.exitCode).toBe(17)

    const missing = spawn(join(profile, "missing-acceptance-process.exe"), [], { windowsHide: true })
    await rejects(ownAcceptanceChild(missing, shutdown), { code: "ENOENT" })
    expect(shutdown).toHaveLength(3)
  } finally {
    await finishAcceptance(profile, shutdown)
  }
  expect(closed).toBe(true)
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  await stopAcceptanceChild(child)
})
