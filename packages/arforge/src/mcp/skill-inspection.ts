import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { type Client, SdkError, SdkErrorCode } from "@modelcontextprotocol/client"
import { type Skill, SkillVerificationError, SkillsClient } from "@modelcontextprotocol/client/ext/skills"

const PREVIEW_MAX_BYTES = 256 * 1024
const CATALOG_MAX_SKILLS = 128
const INSPECTION_TIMEOUT_MS = 5_000

export type SkillRecord = SkillSelection & {
  readonly name: string
  readonly description: string
}

type SkillSelection = { readonly uri: string; readonly manifestSha256: string }
type SkillReader = Pick<SkillsClient, "supported" | "list" | "get" | "read">

export class SkillInspectionError extends Error {
  constructor(readonly reason: "stale" | "verification-failed" | "unavailable") {
    super(`MCP skill ${reason}`)
  }
}

const connectionIDs = new WeakMap<SkillsClient, string>()

class ModernSkillsClient extends SkillsClient {
  constructor(private readonly client: Client) {
    super(client, { skipInvalid: true })
  }

  override get supported() {
    return (
      this.client.getNegotiatedProtocolVersion() === "2026-07-28" &&
      this.client.getServerCapabilities()?.resources !== undefined &&
      super.supported
    )
  }
}

export function attachSkills(client: Client) {
  return new ModernSkillsClient(client)
}

export function connectionIDForSkills(skills: SkillsClient): string {
  const existing = connectionIDs.get(skills)
  if (existing) return existing
  const id = randomBytes(16).toString("hex")
  connectionIDs.set(skills, id)
  return id
}

function readOptions(signal: AbortSignal) {
  return {
    signal: AbortSignal.any([signal, AbortSignal.timeout(INSPECTION_TIMEOUT_MS)]),
    timeout: INSPECTION_TIMEOUT_MS,
  }
}

function assertCurrent(skills: SkillReader, signal: AbortSignal, isCurrent: () => boolean) {
  if (!isCurrent()) throw new SkillInspectionError("stale")
  if (!skills.supported || signal.aborted) throw new SkillInspectionError("unavailable")
}

function prepareRecord(skill: Skill): SkillRecord | undefined {
  if (skill.resources === "dynamic" || skill.uri.length > 2048) return undefined
  // SDK validation has already resolved containment, canonical URI uniqueness
  // and the presence of a static manifest entry.
  const uri = new URL(skill.uri).href
  const manifest = skill.resources.find((resource) => new URL(resource.uri).href === uri)
  if (!manifest || manifest.size > PREVIEW_MAX_BYTES) return undefined
  return {
    uri: skill.uri,
    name: skill.frontmatter.name,
    description: skill.frontmatter.description,
    manifestSha256: manifest.digest.slice("sha256:".length),
  }
}

export async function listVerifiedSkills(
  skills: SkillReader,
  signal: AbortSignal,
  isCurrent: () => boolean,
): Promise<readonly SkillRecord[]> {
  const options = readOptions(signal)
  assertCurrent(skills, options.signal, isCurrent)
  // The SDK enforces the per-connection page cap, walks cursors under this
  // single deadline, and removes invalid and duplicate entries across pages.
  const { skills: entries } = await skills.list({}, options).catch(() => {
    assertCurrent(skills, options.signal, isCurrent)
    throw new SkillInspectionError("unavailable")
  })
  assertCurrent(skills, options.signal, isCurrent)
  if (entries.length > CATALOG_MAX_SKILLS) throw new SkillInspectionError("unavailable")
  return entries.flatMap((entry) => {
    const record = prepareRecord(entry)
    return record ? [record] : []
  })
}

export async function previewVerifiedSkill(
  skills: SkillReader,
  selection: SkillSelection,
  signal: AbortSignal,
  isCurrent: () => boolean,
): Promise<string> {
  const options = readOptions(signal)
  try {
    assertCurrent(skills, options.signal, isCurrent)
    const { skill } = await skills.get(selection.uri, options)
    assertCurrent(skills, options.signal, isCurrent)
    const current = prepareRecord(skill)
    if (!current || current.uri !== selection.uri || current.manifestSha256 !== selection.manifestSha256)
      throw new SkillInspectionError("stale")

    // The SDK validates raw byte size, digest and the full frontmatter.
    // Read only SKILL.md; never follow references or load its instructions.
    const file = await skills.read(skill, undefined, { ...options, cacheMode: "bypass" }).catch((error: unknown) => {
      if (
        error instanceof SkillVerificationError ||
        (error instanceof SdkError && error.code === SdkErrorCode.InvalidResult)
      )
        throw new SkillInspectionError("verification-failed")
      throw error
    })
    assertCurrent(skills, options.signal, isCurrent)
    if (!file.verified || file.text === undefined || file.bytes.byteLength > PREVIEW_MAX_BYTES)
      throw new SkillInspectionError("verification-failed")
    return file.text
  } catch (error) {
    assertCurrent(skills, options.signal, isCurrent)
    if (error instanceof SkillInspectionError) throw error
    throw new SkillInspectionError("unavailable")
  }
}

type SkillScope = {
  readonly tenantID: string
  readonly userID: string
  readonly sessionID: string
  readonly projectID: string
  readonly directory: string
  readonly workspaceID?: string
}

type SkillReceiptSelection = SkillSelection & { readonly server: string; readonly generation: number }

export function createSkillSelectionReceipts() {
  const key = randomBytes(32)
  const signature = (scope: SkillScope, selection: SkillReceiptSelection, connectionID: string) =>
    createHmac("sha256", key)
      .update(
        JSON.stringify([
          scope.tenantID,
          scope.userID,
          scope.sessionID,
          scope.projectID,
          scope.directory,
          scope.workspaceID ?? null,
          selection.server,
          selection.generation,
          selection.uri,
          selection.manifestSha256,
          connectionID,
        ]),
      )
      .digest()

  return {
    issue(scope: SkillScope, selection: SkillReceiptSelection, connectionID: string) {
      return `${connectionID}.${signature(scope, selection, connectionID).toString("hex")}`
    },
    open(scope: SkillScope, selection: SkillReceiptSelection, proof: string) {
      if (!/^[a-f0-9]{32}\.[a-f0-9]{64}$/.test(proof)) return undefined
      const [connectionID, digest] = proof.split(".")
      if (!connectionID || !digest) return undefined
      return timingSafeEqual(signature(scope, selection, connectionID), Buffer.from(digest, "hex"))
        ? connectionID
        : undefined
    },
  }
}
