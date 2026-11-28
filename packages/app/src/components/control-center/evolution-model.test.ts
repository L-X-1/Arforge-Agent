import { describe, expect, test } from "bun:test"
import {
  evolutionActionRequiresReason,
  evolutionActions,
  evolutionAuditAction,
  evolutionAuditState,
  evolutionEvidenceRefs,
  evolutionLearningPatternID,
  evolutionRefreshError,
  readableEvolutionError,
} from "./evolution-model"

describe("governed Evolution UI model", () => {
  test("exposes only lifecycle-valid actions", () => {
    expect(evolutionActions("proposed", false, false)).toEqual(["evaluate", "reject"])
    expect(evolutionActions("evaluated", false, false)).toEqual(["evaluate", "reject"])
    expect(evolutionActions("evaluated", true, false)).toEqual(["evaluate", "approve", "reject"])
    expect(evolutionActions("approved", true, false)).toEqual(["reject", "startCanary"])
    expect(evolutionActions("canary", true, false)).toEqual(["rollback"])
    expect(evolutionActions("canary", true, true)).toEqual(["promote", "rollback"])
    expect(evolutionActions("promoted", true, true)).toEqual(["rollback"])
    expect(evolutionActions("rejected", true, true)).toEqual([])
    expect(evolutionActions("rolled_back", true, true)).toEqual([])
  })

  test("requires human reasons for every decision except isolated evaluation", () => {
    expect(evolutionActionRequiresReason("evaluate")).toBe(false)
    for (const action of ["approve", "reject", "startCanary", "promote", "rollback"] as const)
      expect(evolutionActionRequiresReason(action)).toBe(true)
  })

  test("distinguishes a verified digest from a legacy marker and from an invalid chain", () => {
    expect(evolutionAuditState()).toBe("unknown")
    expect(evolutionAuditState({ valid: true, head_hash: "database" })).toBe("unknown")
    expect(evolutionAuditState({ valid: true, head_hash: "database" }, { valid: true })).toBe("verified")
    expect(evolutionAuditState({ valid: true, head_hash: "a".repeat(64) })).toBe("verified")
    expect(evolutionAuditState({ valid: true, head_hash: "genesis" })).toBe("verified")
    expect(evolutionAuditState({ valid: false, head_hash: "genesis" }, { valid: true })).toBe("invalid")
    expect(evolutionAuditState({ valid: true, head_hash: "genesis" }, { valid: false })).toBe("invalid")
  })

  test("labels durable and legacy audit events consistently without assuming an unknown outcome", () => {
    expect(evolutionAuditAction("proposal_created", {})).toBe("candidate_created")
    expect(evolutionAuditAction("evaluation_recorded", {})).toBe("candidate_evaluated")
    expect(evolutionAuditAction("candidate_approved", {})).toBe("candidate_approved")
    for (const [to, label] of [
      ["eligible", "candidate_approved"],
      ["rejected", "candidate_rejected"],
      ["canary", "canary_started"],
      ["promoted", "candidate_promoted"],
      ["rolled_back", "candidate_rolled_back"],
    ]) expect(evolutionAuditAction("proposal_status_changed", { to })).toBe(label)
    expect(evolutionAuditAction("proposal_status_changed", {})).toBe("proposal_status_changed")
  })

  test("normalizes and deduplicates evidence references", () => {
    expect(evolutionEvidenceRefs("run:1\n learning-pattern:2 \nrun:1\n")).toEqual(["run:1", "learning-pattern:2"])
  })

  test("uses current learning pattern IDs and supported historical numeric IDs", () => {
    expect(evolutionLearningPatternID("learning-pattern:lpat_0123Abc")).toBe("lpat_0123Abc")
    expect(evolutionLearningPatternID("learning-pattern:12")).toBe(12)
    for (const reference of [
      "run:12",
      "learning-pattern:",
      "learning-pattern:0",
      "learning-pattern:01",
      "learning-pattern:9007199254740993",
      "learning-pattern:lpat_",
      "learning-pattern:lpat_0123 ",
      "learning-pattern:lpat_" + "a".repeat(156),
    ]) {
      expect(evolutionLearningPatternID(reference)).toBeUndefined()
    }
  })

  test("turns transport JSON into a readable and deduplicated refresh error", () => {
    const transportError = new Error(
      JSON.stringify({ error: "Web UI unavailable: build the embedded UI or configure ARFORGE_UI_UPSTREAM_URL." }),
    )
    expect(readableEvolutionError(transportError)).toBe(
      "Web UI unavailable: build the embedded UI or configure ARFORGE_UI_UPSTREAM_URL.",
    )
    expect(evolutionRefreshError([transportError, transportError], "Restart required")).toBe("Restart required")
  })
})
