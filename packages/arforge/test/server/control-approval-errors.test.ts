import { describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, PlatformError } from "effect"
import path from "node:path"
import { mapControlApprovalLocationError } from "../../src/server/routes/instance/httpapi/handlers/control-approval-errors"

const directory = path.resolve("control-approval-workspace")
const error = (overrides: Partial<ConstructorParameters<typeof PlatformError.SystemError>[0]> = {}) =>
  PlatformError.systemError({
    _tag: "NotFound",
    module: "FileSystem",
    method: "realPath",
    pathOrDescriptor: directory,
    ...overrides,
  })

describe("control approval location error classification", () => {
  test("maps the exact missing canonical root, including Windows slash aliases", async () => {
    const failure = error({ pathOrDescriptor: directory.replaceAll("\\", "/") })
    for (const effect of [Effect.fail(failure), Effect.die(failure)]) {
      const result = await Effect.runPromiseExit(mapControlApprovalLocationError(effect, directory))
      expect(Exit.isFailure(result)).toBe(true)
      if (!Exit.isFailure(result)) return
      const reason = result.cause.reasons[0]
      expect(Cause.isFailReason(reason) && reason.error).toMatchObject({
        name: "NotFoundError",
        data: { message: "The approval workspace directory does not exist. Restore it and retry." },
      })
    }
  })

  test("preserves access denial, unrelated missing resources, unknown failures and mixed causes", async () => {
    const failures = [
      error({ _tag: "PermissionDenied" }),
      error({ _tag: "Unknown" }),
      error({ pathOrDescriptor: path.join(directory, "config.json") }),
      error({ method: "readFile" }),
      new Error("initialization failed"),
    ]
    const causes = failures.map((failure) => Cause.die(failure))
    causes.push(Cause.combine(Cause.die(error()), Cause.die(failures[0])))
    for (const cause of causes) {
      const result = await Effect.runPromiseExit(mapControlApprovalLocationError(Effect.failCause(cause), directory))
      expect(Exit.isFailure(result)).toBe(true)
      if (!Exit.isFailure(result)) return
      expect(result.cause).toEqual(cause)
    }
  })

  test("does not preflight or clear an already available pending queue", async () => {
    const pending = [{ id: "apr_existing" }]
    expect(await Effect.runPromise(mapControlApprovalLocationError(Effect.succeed(pending), directory))).toBe(pending)
  })
})
