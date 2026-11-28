import { unwrap } from "solid-js/store"

export function isCurrentFollowupAction(input: { source: object; owner: { current: () => boolean } }, source: object) {
  // TanStack exposes mutation variables through a Solid store, which wraps the SDK.
  return input.owner.current() && (input.source === source || unwrap(input.source) === source)
}
