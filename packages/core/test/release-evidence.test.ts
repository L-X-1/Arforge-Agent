import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { buildReleaseEvidence, verifyReleaseEvidence } from "../../../script/release-evidence"
import { createReleaseSource } from "./fixture/release-source"
import { tmpdir } from "./fixture/tmpdir"

test("release evidence is deterministic and verifies its SBOM/provenance hashes", async () => {
  await using fixture = await tmpdir()
  const root = await createReleaseSource(fixture.path)
  const firstDir = join(fixture.path, "first")
  const secondDir = join(fixture.path, "second")
  const first = await buildReleaseEvidence({ root, outputDir: firstDir, allowDirty: true, sourceDateEpoch: "0" })
  const second = await buildReleaseEvidence({ root, outputDir: secondDir, allowDirty: true, sourceDateEpoch: "0" })

  expect(first.signature.status).toBe("candidate")
  expect(first.manifest).toEqual(second.manifest)
  expect((await verifyReleaseEvidence(firstDir, false, root)).verifiedFiles.length).toBe(4)
  expect(JSON.parse(await readFile(join(firstDir, "sbom.cdx.json"), "utf8"))).toMatchObject({
    bomFormat: "CycloneDX",
    components: [{ name: "release-test-dependency", version: "1.0.0", licenses: [{ license: { id: "MIT" } }] }],
  })
}, 15_000)

test("release evidence rejects tampering and never upgrades a candidate to signed", async () => {
  await using fixture = await tmpdir()
  const root = await createReleaseSource(fixture.path)
  const outputDir = join(fixture.path, "evidence")
  await buildReleaseEvidence({ root, outputDir, allowDirty: true, sourceDateEpoch: "0" })
  await writeFile(join(outputDir, "provenance.json"), "tampered", "utf8")
  await expect(verifyReleaseEvidence(outputDir, false, root)).rejects.toThrow("hash mismatch")

  await expect(
    buildReleaseEvidence({ root, outputDir, allowDirty: true, sourceDateEpoch: "0", requireSigned: true }),
  ).rejects.toThrow("not signed")
}, 15_000)

test("signed status requires a digest-bound artifact and protected review metadata", async () => {
  await using fixture = await tmpdir()
  const root = await createReleaseSource(fixture.path)
  const artifactDir = join(root, "artifacts")
  const outputDir = join(fixture.path, "evidence")
  await mkdir(artifactDir)
  const artifactPath = join(artifactDir, "candidate.exe")
  await writeFile(artifactPath, "signed-candidate-fixture", "utf8")
  const digest = createHash("sha256")
    .update(await readFile(artifactPath))
    .digest("hex")
  const artifactName = artifactPath.slice(root.length + 1).replaceAll("\\", "/")
  const signatureEvidencePath = join(artifactDir, "signed-candidate.json")
  await writeFile(
    signatureEvidencePath,
    JSON.stringify({
      schema_version: 2,
      status: "pass",
      private_key_export_blocked: true,
      required_reviewers_approved: true,
      signing_material_removed: true,
      artifacts: [
        {
          name: artifactName,
          sha256: digest,
          signature_status: "Valid",
          timestamped: true,
          signer_subject: "CN=Arforge Test Signer",
        },
      ],
    }),
    "utf8",
  )

  const report = await buildReleaseEvidence({
    root,
    outputDir,
    artifacts: [artifactPath],
    signatureEvidence: signatureEvidencePath,
    allowDirty: true,
    sourceDateEpoch: "0",
    requireSigned: true,
  })
  expect(report.signature.status).toBe("signed")
  expect((await verifyReleaseEvidence(outputDir, true, root)).signature.status).toBe("signed")
})
