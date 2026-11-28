import { Cause, Effect, PlatformError } from "effect"
import path from "node:path"
import { ApiNotFoundError, notFound } from "../errors"

/** Only the requested location's missing canonical root is a recoverable 404. */
export function mapControlApprovalLocationError<A, E, R>(effect: Effect.Effect<A, E, R>, directory: string) {
  return effect.pipe(
    Effect.catchCause((cause): Effect.Effect<never, E | ApiNotFoundError> => {
      const missing =
        cause.reasons.length > 0 &&
        cause.reasons.every((reason) => {
          const error = Cause.isDieReason(reason)
            ? reason.defect
            : Cause.isFailReason(reason)
              ? reason.error
              : undefined
          if (!(error instanceof PlatformError.PlatformError)) return false
          const detail = error.reason
          return (
            detail._tag === "NotFound" &&
            detail.module === "FileSystem" &&
            detail.method === "realPath" &&
            typeof detail.pathOrDescriptor === "string" &&
            path.resolve(detail.pathOrDescriptor) === path.resolve(directory)
          )
        })
      if (!missing) return Effect.failCause(cause)
      return Effect.fail(notFound("The approval workspace directory does not exist. Restore it and retry."))
    }),
  )
}
