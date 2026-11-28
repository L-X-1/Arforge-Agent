import { expect, test } from "bun:test"
import { Schema } from "effect"
import { HttpApiMiddleware } from "effect/unstable/httpapi"
import { makeAgentCapabilityGroup } from "../src/groups/agent-capability"

class Location extends HttpApiMiddleware.Service<Location>()("evolution-pattern-test/location") {}

test("accepts current learning pattern IDs and existing numeric paths", () => {
  const endpoint = makeAgentCapabilityGroup(Location).endpoints["agentCapability.evolutionFromPattern"]
  expect(endpoint.path).toBe("/api/agent-capabilities/evolution/patterns/:patternID/candidate")
  if (!endpoint.params) throw new Error("Evolution pattern path parameter schema is absent")
  const decode = Schema.decodeUnknownSync(Schema.make<Schema.Codec<unknown>>(endpoint.params.ast))
  expect(decode({ patternID: "lpat_0123Abc" })).toEqual({ patternID: "lpat_0123Abc" })
  expect(decode({ patternID: "42" })).toEqual({ patternID: 42 })
  for (const patternID of ["", "xyz", "0", "-2", "lpat_", "lpat_abc ", "lpat_" + "a".repeat(156)]) {
    expect(() => decode({ patternID })).toThrow()
  }
})
