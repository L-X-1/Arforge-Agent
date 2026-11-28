import { execFile, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { rm } from "node:fs/promises"

const childExited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null

export async function stopAcceptanceChild(child: ChildProcess) {
  if (!child.pid || childExited(child)) return
  const deadline = new AbortController()
  const timeout = setTimeout(() => deadline.abort(), 15_000)
  try {
    const exited = once(child, "exit", { signal: deadline.signal })
    const terminate = async () => {
      if (process.platform === "win32") {
        await new Promise<void>((done) => {
          execFile("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
            windowsHide: true,
            timeout: 5000,
          }, () => done())
        })
      }
      if (!childExited(child)) child.kill()
    }
    await Promise.all([exited, terminate()])
  } catch (error) {
    if (deadline.signal.aborted) throw new Error(`Owned acceptance process ${child.pid} did not exit`, { cause: error })
    throw error
  } finally {
    clearTimeout(timeout)
    deadline.abort()
  }
}

export async function ownAcceptanceChild(
  child: ChildProcess,
  shutdown: Array<() => Promise<void>>,
  close?: () => void,
) {
  shutdown.push(async () => {
    try {
      close?.()
    } finally {
      await stopAcceptanceChild(child)
    }
  })
  await once(child, "spawn")
}

export async function removeAcceptanceProfile(directory: string) {
  if (process.env.ARFORGE_KEEP_ACCEPTANCE_PROFILE === "1") {
    console.log(`Acceptance profile retained: ${directory}`)
    return
  }
  await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
}

export async function finishAcceptance(
  directory: string,
  shutdown: ReadonlyArray<() => void | Promise<void>>,
  failure?: unknown,
) {
  const results = await Promise.allSettled(shutdown.map(async (dispose) => dispose()))
  const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : [])
  if (!errors.length) {
    await removeAcceptanceProfile(directory).catch((error) => errors.push(error))
  }
  if (errors.length) {
    if (failure !== undefined) errors.unshift(failure)
    throw new AggregateError(errors, `Could not clean up desktop acceptance fixture ${directory}`)
  }
}
