import { nativeHealth } from "@arforge-ai/core/capability-catalog"
import { Database } from "@arforge-ai/core/database/database"
import { usesPostgres } from "@arforge-ai/core/database/dialect"
import { Global } from "@arforge-ai/core/global"
import { InstallationVersion } from "@arforge-ai/core/installation/version"
import { pruneLogs, scanSensitiveFiles } from "@arforge-ai/core/private-operations"
import { SessionTable } from "@arforge-ai/core/session/sql"
import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import { constants } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Api } from "../api"
import { IdentityContext } from "../identity-context"
import { response } from "../location"
import { resolveProductRoot } from "../product-root"
import { projectLocalOperations } from "../private-operation-projection"

const productRoot = resolveProductRoot()
const runtimeVersion = (() => {
  const bunVersion = typeof Bun !== "undefined" ? Bun.version : process.versions.bun
  if (bunVersion) return `Bun ${bunVersion}`
  const electronVersion = process.versions.electron
  return electronVersion
    ? `Node ${process.versions.node} · Electron ${electronVersion}`
    : `Node ${process.versions.node}`
})()

const message = (error: unknown) =>
  (error instanceof Error ? error.message : String(error))
    .replace(/\b(postgresql|postgres|mysql):\/\/[^\s]+/gi, "$1://[REDACTED]")
    .replace(/\b(password|passwd|pwd|token|secret)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .slice(0, 300)

export const PrivateOperationHandler = HttpApiBuilder.group(Api, "server.privateOperation", (handlers) =>
  handlers.handle(
    "privateOperation.overview",
    Effect.fn(function* () {
      const principal = yield* IdentityContext.Current
      const hostOperationsAvailable = IdentityContext.isLocalOwner(principal)
      const { db } = yield* Database.Service
      const sessions = yield* db
        .select({
          cost: SessionTable.cost,
          tokens_input: SessionTable.tokens_input,
          tokens_output: SessionTable.tokens_output,
          tokens_reasoning: SessionTable.tokens_reasoning,
          tokens_cache_read: SessionTable.tokens_cache_read,
          tokens_cache_write: SessionTable.tokens_cache_write,
        })
        .from(SessionTable)
        .where(hostOperationsAvailable ? undefined : and(
          eq(SessionTable.tenant_id, principal.tenantID),
          eq(SessionTable.owner_user_id, principal.userID),
        ))
        .all()
        .pipe(Effect.orDie)
      const usage = sessions.reduce(
        (acc, session) => {
          acc.cost += session.cost
          acc.input += session.tokens_input
          acc.output += session.tokens_output
          acc.reasoning += session.tokens_reasoning
          acc.cacheRead += session.tokens_cache_read
          acc.cacheWrite += session.tokens_cache_write
          return acc
        },
        { cost: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      )
      const generatedAt = new Date().toISOString()
      const base = {
        schemaVersion: 1 as const,
        generatedAt,
        readOnly: true as const,
        usage: {
          sessions: sessions.length,
          cost: usage.cost,
          tokens: {
            input: usage.input,
            output: usage.output,
            reasoning: usage.reasoning,
            cacheRead: usage.cacheRead,
            cacheWrite: usage.cacheWrite,
            total: usage.input + usage.output + usage.reasoning + usage.cacheRead + usage.cacheWrite,
          },
        },
      }
      if (!hostOperationsAvailable) return yield* response(
        Effect.succeed({
          ...base,
          hostOperationsAvailable: false as const,
          doctor: { ok: false, passed: 0, failed: 0, checks: [] },
          backup: { available: false, bytes: 0, encrypted: false, checksumVerified: false, restoreListVerified: false },
          recoveryDrill: { available: false, passed: false, tables: 0, sourceRows: 0, restoredRows: 0, differences: 0 },
          secrets: { filesScanned: 0, filesSkipped: 0, findingFiles: 0, findings: 0, truncated: false },
          logs: { retentionDays: 0, cutoff: generatedAt, files: 0, bytes: 0 },
        }),
      )

      const storage = yield* Effect.promise(() =>
        Promise.all(
          [Global.Path.data, Global.Path.config, Global.Path.state, Global.Path.cache, Global.Path.log].map(
            async (directory) => {
              await fs.access(directory, constants.R_OK | constants.W_OK)
            },
          ),
        ).then(
          () => ({ ok: true, detail: "5 个私人数据目录可读写" }),
          (error) => ({ ok: false, detail: message(error) }),
        ),
      )
      const agent = yield* Effect.succeed(nativeHealth()).pipe(
        Effect.map((health) => ({
          ok: health.status === "ok",
          detail: health.status === "ok" ? `Arforge Agent ${String(health.version ?? "")}` : "Agent 健康响应异常",
        })),
        Effect.catch((error) => Effect.succeed({ ok: false, detail: message(error) })),
      )
      const checks = [
        {
          id: "runtime",
          label: "统一运行时",
          ok: true,
          detail: `Arforge ${InstallationVersion} · ${runtimeVersion}`,
        },
        { id: "workspace", label: "工作区", ok: true, detail: productRoot },
        { id: "storage", label: "私人目录", ...storage },
        {
          id: "database",
          label: "数据库",
          // The usage query above has already succeeded on the active database.
          ok: true,
          detail: `${usesPostgres ? "PostgreSQL" : "SQLite"} 会话用量读取正常`,
        },
        { id: "agent-bridge", label: "Agent 能力引擎", ...agent },
      ]
      const backupOverride = process.env.ARFORGE_BACKUP_DIRECTORY
      const backupDirectories = backupOverride !== undefined
        ? [backupOverride]
        : [
            path.join(process.env.LOCALAPPDATA ?? Global.Path.data, "Arforge", "backups", "postgresql"),
            // The Python scheduled task places its archives under the OS user
            // directory, independently of any custom Arforge profile path.
            path.join(os.homedir(), "ArforgeBackups", "PostgreSQL"),
          ]
      const [localOperations, secrets, logs] = yield* Effect.promise(() =>
        Promise.all([
          projectLocalOperations({
            backupDirectories,
            // Recovery drills now default next to the backups (packaged runtime
            // safe); the repository artifacts directory stays readable for
            // reports produced by the previous layout.
            drillDirectories: [
              ...backupDirectories.map((directory) => path.join(directory, "recovery-drills")),
              path.join(productRoot, "artifacts", "recovery-drills"),
            ],
          }),
          scanSensitiveFiles(Global.Path.data, {
            maxFiles: 2_000,
            excludeDirectories: ["repos", "snapshot", "log"],
          }),
          pruneLogs(Global.Path.log, 30),
        ]),
      )
      const passed = checks.filter((check) => check.ok).length
      const findingCount = secrets.findings.reduce(
        (sum, finding) => sum + Object.values(finding.categories).reduce((itemSum, count) => itemSum + count, 0),
        0,
      )
      return yield* response(
        Effect.succeed({
          ...base,
          doctor: {
            ok: passed === checks.length,
            passed,
            failed: checks.length - passed,
            checks,
          },
          backup: localOperations.backup,
          recoveryDrill: localOperations.recoveryDrill,
          windowsBackupTasks: localOperations.windowsBackupTasks,
          secrets: {
            filesScanned: secrets.filesScanned,
            filesSkipped: secrets.filesSkipped,
            findingFiles: secrets.findings.length,
            findings: findingCount,
            truncated: secrets.truncated,
          },
          logs: {
            retentionDays: logs.retentionDays,
            cutoff: logs.cutoff,
            files: logs.files,
            bytes: logs.bytes,
          },
        }),
      )
    }),
  ),
)
