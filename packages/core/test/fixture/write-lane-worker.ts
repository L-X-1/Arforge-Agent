import { readFile, writeFile } from "node:fs/promises"
import { withWriteLane } from "@arforge-ai/core/runtime/write-conflict-control"
import { Flock } from "@arforge-ai/core/util/flock"

const [lockDirectory, workspace, acquiredMarker, releasedMarker] = Bun.argv.slice(2)
if (!lockDirectory || !workspace || !acquiredMarker || !releasedMarker)
  throw new Error("missing write-lane fixture input")

const withLock = Flock.withLock
let announced = false
Flock.withLock = (key, work, options) =>
  withLock(key, work, {
    ...options,
    async onWait(event) {
      if (!announced) {
        process.send?.("waiting")
        announced = true
      }
      await options?.onWait?.(event)
    },
  })

await withWriteLane(
  {
    parentRunID: "fixture-parent",
    childRunID: "fixture-child",
    nodeID: "fixture-node",
    ownerID: `fixture-${process.pid}`,
    workspace,
    access: "write",
    isolation: "workspace-exclusive",
  },
  new AbortController().signal,
  async () => {
    if ((await readFile(releasedMarker, "utf8")) !== "released") {
      throw new Error("Worker acquired the lane before the parent release")
    }
    await writeFile(acquiredMarker, "acquired", { flag: "wx" })
  },
  { lockDirectory },
)
