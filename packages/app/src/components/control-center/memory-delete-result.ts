import type { OperationsApi } from "@/utils/server"
import { isMemoryNotFoundError } from "@/utils/server-errors"

type Input = Parameters<OperationsApi["memories"]["get"]>[0]

export async function readMemoryDeleteResult(
  get: (input: Input) => Promise<{ readonly id: Input["memoryID"] }>,
  location: Input["location"],
  ids: readonly Input["memoryID"][],
  isCurrent: () => boolean,
) {
  let remaining = 0
  for (let index = 0; index < ids.length; index += 5) {
    if (!isCurrent()) return
    const found = await Promise.all(
      ids.slice(index, index + 5).map(async (memoryID) => {
        try {
          const memory = await get({ location, memoryID })
          return memory.id === memoryID ? 1 : undefined
        } catch (error) {
          return isMemoryNotFoundError(error, memoryID) ? 0 : undefined
        }
      }),
    )
    for (const count of found) {
      if (count === undefined) return
      remaining += count
    }
  }
  if (isCurrent()) return { remaining }
}
