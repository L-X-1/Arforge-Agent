import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server"
import { memorySkillFiles, SkillsExtension } from "@modelcontextprotocol/server/ext/skills"
import {
  attachSkills,
  connectionIDForSkills,
  createSkillSelectionReceipts,
  listVerifiedSkills,
  previewVerifiedSkill,
  SkillInspectionError,
} from "../../src/mcp/skill-inspection"

const uri = "skill://review/SKILL.md"
const manifest = "---\nname: review\ndescription: Read the review checklist.\n---\n\n# Review\n\n<literal> α\n"
const now = () => true

async function failureReason(read: Promise<unknown>) {
  try {
    await read
  } catch (error) {
    if (error instanceof SkillInspectionError) return error.reason
    throw error
  }
}

async function fixture(text?: string, substitute?: string) {
  const methods: string[] = []
  const catalog =
    text === undefined ? undefined : await SkillsExtension.load(memorySkillFiles({ "review/SKILL.md": text }))
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "skill-inspection", version: "1" })
    if (substitute !== undefined) {
      server.registerResource("substitute", uri, { mimeType: "text/markdown" }, (target) => ({
        contents: [{ uri: target.href, mimeType: "text/markdown", text: substitute }],
      }))
    }
    catalog?.attach(server)
    return server
  })
  const client = new Client(
    { name: "skill-review-test", version: "1" },
    {
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      inputRequired: { autoFulfill: false },
      listMaxPages: 2,
    },
  )
  const skills = attachSkills(client)
  const close = async () => {
    await client.close()
    await handler.close()
  }
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
        fetch: async (url, options) => {
          const request = new Request(url, options)
          if (request.method === "POST") {
            const message: unknown = await request.clone().json()
            if (message && typeof message === "object" && "method" in message && typeof message.method === "string")
              methods.push(message.method)
          }
          return handler.fetch(request)
        },
      }),
    )
    return { skills, methods, close }
  } catch (error) {
    await close()
    throw error
  }
}

test("inspects the exact available skill from each modern connection as literal verified text", async () => {
  const other = manifest.replace("# Review", "# Source B")
  const first = await fixture(manifest)
  const second = await fixture(other)
  try {
    const signal = new AbortController().signal
    const [one] = await listVerifiedSkills(first.skills, signal, now)
    const [two] = await listVerifiedSkills(second.skills, signal, now)
    expect(one).toEqual({
      uri,
      name: "review",
      description: "Read the review checklist.",
      manifestSha256: createHash("sha256").update(manifest).digest("hex"),
    })
    expect(two.uri).toBe(one.uri)
    expect(two.manifestSha256).not.toBe(one.manifestSha256)
    expect(connectionIDForSkills(first.skills)).not.toBe(connectionIDForSkills(second.skills))
    expect(await previewVerifiedSkill(first.skills, one, signal, now)).toBe(manifest)
    expect(await previewVerifiedSkill(second.skills, two, signal, now)).toBe(other)
    expect(await failureReason(previewVerifiedSkill(second.skills, one, signal, now))).toBe("stale")
    expect(first.methods).toEqual(["server/discover", "skills/list", "skills/get", "resources/read"])
    expect(second.methods).toEqual(["server/discover", "skills/list", "skills/get", "resources/read", "skills/get"])
  } finally {
    await first.close()
    await second.close()
  }
})

test("checks negotiated support and rejects SDK verification failures even with same-length bytes", async () => {
  const unsupported = await fixture()
  const tampered = await fixture(manifest, manifest.replace("# Review", "# Edited"))
  try {
    const signal = new AbortController().signal
    expect(unsupported.skills.supported).toBe(false)
    expect(await failureReason(listVerifiedSkills(unsupported.skills, signal, now))).toBe("unavailable")
    expect(unsupported.methods).toEqual(["server/discover"])
    const [selected] = await listVerifiedSkills(tampered.skills, signal, now)
    expect(await failureReason(previewVerifiedSkill(tampered.skills, selected, signal, now))).toBe(
      "verification-failed",
    )
    expect(tampered.methods).toEqual(["server/discover", "skills/list", "skills/get", "resources/read"])
  } finally {
    await unsupported.close()
    await tampered.close()
  }
})

test("does not dispatch or return a preview across a generation change", async () => {
  const source = await fixture(manifest)
  try {
    const signal = new AbortController().signal
    const [selection] = await listVerifiedSkills(source.skills, signal, now)
    expect(await failureReason(previewVerifiedSkill(source.skills, selection, signal, () => false))).toBe("stale")
    expect(
      await failureReason(
        previewVerifiedSkill(source.skills, selection, signal, () => !source.methods.includes("skills/get")),
      ),
    ).toBe("stale")
    expect(source.methods).toEqual(["server/discover", "skills/list", "skills/get"])
    expect(
      await failureReason(
        previewVerifiedSkill(source.skills, selection, signal, () => !source.methods.includes("resources/read")),
      ),
    ).toBe("stale")
    expect(source.methods).toEqual(["server/discover", "skills/list", "skills/get", "skills/get", "resources/read"])
  } finally {
    await source.close()
  }
})

test("binds a catalog receipt to the exact principal, location, source, generation and digest", () => {
  const receipts = createSkillSelectionReceipts()
  const scope = {
    tenantID: "tenant-a",
    userID: "user-a",
    sessionID: "user-session-a",
    directory: "fixture",
    projectID: "project-a",
  }
  const selected = { server: "same", generation: 1, uri, manifestSha256: "a".repeat(64) }
  const connectionID = "b".repeat(32)
  const proof = receipts.issue(scope, selected, connectionID)
  expect(receipts.open(scope, selected, proof)).toBe(connectionID)
  for (const field of ["tenantID", "userID", "sessionID", "directory", "workspaceID", "projectID"] as const)
    expect(receipts.open({ ...scope, [field]: "other" }, selected, proof)).toBeUndefined()
  for (const changes of [
    { server: "another" },
    { generation: 2 },
    { uri: "skill://test/SKILL.md" },
    { manifestSha256: "c".repeat(64) },
  ])
    expect(receipts.open(scope, { ...selected, ...changes }, proof)).toBeUndefined()
  expect(receipts.open(scope, selected, `c${proof.slice(1)}`)).toBeUndefined()
  expect(createSkillSelectionReceipts().open(scope, selected, proof)).toBeUndefined()
})
