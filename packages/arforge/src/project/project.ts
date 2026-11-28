import { LayerNode } from "@arforge-ai/core/effect/layer-node"
import { and, eq, sql } from "drizzle-orm"
import { Database } from "@arforge-ai/core/database/database"
import { usesPostgres } from "@arforge-ai/core/database/dialect"
import * as TransactionEffects from "@arforge-ai/core/database/transaction-effects"
import { ProjectDirectoryTable, ProjectTable } from "@arforge-ai/core/project/sql"
import { ProjectDirectories } from "@arforge-ai/core/project/directories"
import { SessionTable } from "@arforge-ai/core/session/sql"
import { WorkspaceTable } from "@arforge-ai/core/control-plane/workspace.sql"
import { Flag } from "@arforge-ai/core/flag/flag"
import { KeyedMutex } from "@arforge-ai/core/effect/keyed-mutex"
import { which } from "@arforge-ai/core/util/which"
import { Command } from "@/command"
import { InstanceState } from "@/effect/instance-state"
import { Effect, Layer, Scope, Context, Stream, Types, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { FSUtil } from "@arforge-ai/core/fs-util"
import { AppProcess } from "@arforge-ai/core/process"
import { ProjectV2 } from "@arforge-ai/core/project"
import { CrossSpawnSpawner } from "@arforge-ai/core/cross-spawn-spawner"
import { AbsolutePath } from "@arforge-ai/core/schema"
import { serviceUse } from "@arforge-ai/core/effect/service-use"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { EventV2 } from "@arforge-ai/core/event"
import { Project } from "@arforge-ai/schema/project"

export const Info = Project.Info
export type Info = Types.DeepMutable<Schema.Schema.Type<typeof Info>>

export const Event = {
  Updated: Project.Event.Updated,
}

type Row = typeof ProjectTable.$inferSelect

// Keep event and HTTP response ordering even when several writers share one millisecond.
function projectUpdatedAt(now = Date.now()) {
  return sql`case when ${ProjectTable.time_updated} >= ${now} then ${ProjectTable.time_updated} + 1 else ${now} end`
}

export function fromRow(row: Row): Info {
  const icon =
    row.icon_url || row.icon_url_override || row.icon_color
      ? {
          url: row.icon_url ?? undefined,
          override: row.icon_url_override ?? undefined,
          color: row.icon_color ?? undefined,
        }
      : undefined
  return {
    id: row.id,
    worktree: row.worktree,
    vcs: row.vcs ? Schema.decodeUnknownSync(Project.Vcs)(row.vcs) : undefined,
    name: row.name ?? undefined,
    icon,
    time: {
      created: row.time_created,
      updated: row.time_updated,
      initialized: row.time_initialized ?? undefined,
    },
    sandboxes: row.sandboxes,
    commands: row.commands ?? undefined,
  }
}

export const UpdateInput = Schema.Struct({
  projectID: ProjectV2.ID,
  name: Schema.optional(Schema.String),
  icon: Schema.optional(Project.Icon),
  commands: Schema.optional(Project.Commands),
})
export type UpdateInput = Types.DeepMutable<Schema.Schema.Type<typeof UpdateInput>>

export const UpdatePayload = Schema.Struct({
  name: Schema.optional(Schema.String),
  icon: Schema.optional(Project.Icon),
  commands: Schema.optional(Project.Commands),
}).annotate({ identifier: "ProjectUpdateInput" })
export type UpdatePayload = Types.DeepMutable<Schema.Schema.Type<typeof UpdatePayload>>

type UpdateScope = { principal: Database.Principal; worktree?: string; defaultColor?: boolean }

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Project.NotFoundError", {
  projectID: ProjectV2.ID,
}) {}

function sandboxKey(directory: string) {
  const resolved = FSUtil.resolve(directory)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

// ---------------------------------------------------------------------------
// Effect service
// ---------------------------------------------------------------------------

export interface Interface {
  /**
   * Per-instance setup. Subscribes to the `/init` slash command for the
   * current instance and stamps the project's initialized timestamp when it
   * fires. Subscription lifetime is tied to the per-instance state scope.
   */
  readonly init: () => Effect.Effect<void>
  readonly fromDirectory: (directory: string) => Effect.Effect<{ project: Info; sandbox: string }>
  readonly discover: (input: Info) => Effect.Effect<void>
  readonly list: () => Effect.Effect<Info[]>
  readonly get: (id: ProjectV2.ID) => Effect.Effect<Info | undefined>
  readonly update: (input: UpdateInput, scope?: UpdateScope) => Effect.Effect<Info, NotFoundError>
  readonly initGit: (input: { directory: string; project: Info }) => Effect.Effect<Info>
  readonly setInitialized: (id: ProjectV2.ID) => Effect.Effect<void>
  readonly sandboxes: (id: ProjectV2.ID) => Effect.Effect<string[]>
  readonly addSandbox: (id: ProjectV2.ID, directory: string) => Effect.Effect<void>
  readonly removeSandbox: (id: ProjectV2.ID, directory: string) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@arforge/Project") {}

type GitResult = { code: number; text: string; stderr: string }

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const projectV2 = yield* ProjectV2.Service
    const projectDirectories = yield* ProjectDirectories.Service
    const events = yield* EventV2Bridge.Service
    const flags = yield* RuntimeFlags.Service
    const { db } = yield* Database.Service

    const git = Effect.fnUntraced(
      function* (args: string[], opts?: { cwd?: string }) {
        const handle = yield* spawner.spawn(
          ChildProcess.make("git", args, { cwd: opts?.cwd, extendEnv: true, stdin: "ignore" }),
        )
        const [text, stderr] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
          { concurrency: 2 },
        )
        const code = yield* handle.exitCode
        return { code, text, stderr } satisfies GitResult
      },
      Effect.scoped,
      Effect.catch(() => Effect.succeed({ code: 1, text: "", stderr: "" } satisfies GitResult)),
    )

    const publications = yield* KeyedMutex.make<ProjectV2.ID>()
    const emitUpdated = (saved: Row) =>
      TransactionEffects.afterCommit(
        db.$client,
        publications.withLock(saved.id)(
          Effect.gen(function* () {
            // Discovery can finish recording its directory after a PATCH has
            // committed. Publish the latest row in the same order on both feeds.
            const principal = { tenantID: saved.tenant_id, userID: saved.owner_user_id }
            const row = yield* db
              .select()
              .from(ProjectTable)
              .where(
                and(
                  eq(ProjectTable.id, saved.id),
                  eq(ProjectTable.tenant_id, principal.tenantID),
                  eq(ProjectTable.owner_user_id, principal.userID),
                ),
              )
              .get()
              .pipe(Effect.orDie)
            if (!row) return
            yield* Database.principalContext(principal, events.publish(Event.Updated, fromRow(row)))
          }),
        ),
      )

    const fakeVcs = Schema.decodeUnknownSync(Schema.optional(Project.Vcs))(Flag.ARFORGE_FAKE_VCS)

    const scope = yield* Scope.Scope

    const migrateProjectId = Effect.fn("Project.migrateProjectId")(function* (
      oldID: ProjectV2.ID | undefined,
      newID: ProjectV2.ID,
    ) {
      if (!oldID) return
      if (ProjectV2.ID.isGlobal(oldID)) return
      if (oldID === newID) return

      yield* db
        .transaction(
          (d) =>
            Effect.gen(function* () {
              const oldProject = yield* d.select().from(ProjectTable).where(eq(ProjectTable.id, oldID)).get()
              const newProject = yield* d.select().from(ProjectTable).where(eq(ProjectTable.id, newID)).get()
              if (oldProject && !newProject) {
                yield* d
                  .insert(ProjectTable)
                  .values({
                    ...oldProject,
                    id: newID,
                    time_updated: Date.now(),
                  })
                  .run()
              }

              // Project directories may be shared across distinct
              // checkouts which have diverged. Clear the directory
              // list and rely on it being re-populated to ensure
              // accuracy
              yield* d.delete(ProjectDirectoryTable).where(eq(ProjectDirectoryTable.project_id, oldID)).run()

              yield* d
                .update(SessionTable)
                .set({ project_id: newID, time_updated: sql`${SessionTable.time_updated}` })
                .where(eq(SessionTable.project_id, oldID))
                .run()
              yield* d
                .update(WorkspaceTable)
                .set({ project_id: newID })
                .where(eq(WorkspaceTable.project_id, oldID))
                .run()

              if (oldProject) yield* d.delete(ProjectTable).where(eq(ProjectTable.id, oldID)).run()
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
    })

    const saveProjectDirectory = Effect.fn("Project.saveProjectDirectory")(function* (input: {
      projectID: ProjectV2.ID
      directory: string
    }) {
      if (ProjectV2.ID.isGlobal(input.projectID)) return
      const opened = AbsolutePath.make(FSUtil.resolve(input.directory))
      yield* projectDirectories
        .create({
          directory: opened,
          projectID: input.projectID,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("project directory persistence failed", { projectID: input.projectID, cause }),
          ),
        )
    })

    const fromDirectory = Effect.fn("Project.fromDirectory")(function* (directory: string) {
      yield* Effect.logInfo("fromDirectory", { directory })

      const data = yield* projectV2.resolve(AbsolutePath.make(directory))
      const worktree = ProjectV2.ID.isGlobal(data.id) && !data.vcs ? "/" : data.directory

      // Phase 2: upsert
      const projectID = ProjectV2.ID.make(data.id)
      yield* migrateProjectId(data.previous ? ProjectV2.ID.make(data.previous) : undefined, projectID)
      const row = yield* db.select().from(ProjectTable).where(eq(ProjectTable.id, projectID)).get().pipe(Effect.orDie)
      const existing = row
        ? fromRow(row)
        : {
            id: projectID,
            worktree,
            vcs: data.vcs?.type ?? fakeVcs,
            sandboxes: [] as string[],
            time: { created: Date.now(), updated: Date.now() },
          }

      if (flags.experimentalIconDiscovery) yield* discover(existing).pipe(Effect.ignore, Effect.forkIn(scope))

      const result: Info = {
        ...existing,
        worktree: ProjectV2.ID.isGlobal(projectID) ? worktree : existing.worktree,
        vcs: data.vcs?.type ?? fakeVcs,
        time: { ...existing.time, updated: Date.now() },
      }
      if (
        !ProjectV2.ID.isGlobal(projectID) &&
        data.directory !== result.worktree &&
        !result.sandboxes.includes(data.directory)
      )
        result.sandboxes.push(data.directory)
      result.sandboxes = yield* Effect.forEach(
        result.sandboxes,
        (s) =>
          fs.exists(s).pipe(
            Effect.orDie,
            Effect.map((exists) => (exists ? s : undefined)),
          ),
        { concurrency: "unbounded" },
      ).pipe(Effect.map((arr) => arr.filter((x): x is string => x !== undefined)))

      const values = {
        id: result.id,
        worktree: AbsolutePath.make(result.worktree),
        vcs: result.vcs ?? null,
        name: result.name,
        icon_url: result.icon?.url,
        icon_url_override: result.icon?.override,
        icon_color: result.icon?.color,
        time_created: result.time.created,
        time_updated: result.time.updated,
        time_initialized: result.time.initialized,
        sandboxes: result.sandboxes.map((sandbox) => AbsolutePath.make(sandbox)),
        commands: result.commands,
      }
      const refreshFields = {
        worktree: values.worktree,
        vcs: values.vcs,
        time_updated: projectUpdatedAt(values.time_updated),
        sandboxes: values.sandboxes,
      }
      // PostgreSQL's project visibility policy looks up the stored project row.
      // Insert without RETURNING before requesting visibility in the same transaction.
      const saved = yield* (usesPostgres && !row
        ? db.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.insert(ProjectTable).values(values).onConflictDoNothing().run()
              return yield* tx.update(ProjectTable).set(refreshFields).where(eq(ProjectTable.id, projectID)).returning().get()
            }),
          )
        : db.insert(ProjectTable).values(values)
            .onConflictDoUpdate({ target: ProjectTable.id, set: refreshFields }).returning().get()
      ).pipe(Effect.orDie)
      if (!saved) return yield* Effect.die(new Error(`Project not saved: ${projectID}`))

      if (!ProjectV2.ID.isGlobal(projectID)) {
        const principal = (yield* Database.CurrentPrincipal) ?? Database.DefaultLocalPrincipal
        yield* db
          .update(SessionTable)
          .set({ project_id: projectID })
          .where(and(
            eq(SessionTable.project_id, data.fallbackID ?? ProjectV2.ID.global),
            eq(SessionTable.directory, data.directory),
            eq(SessionTable.tenant_id, principal.tenantID),
            eq(SessionTable.owner_user_id, principal.userID),
          ))
          .run()
          .pipe(Effect.orDie)
      }

      yield* saveProjectDirectory({
        projectID,
        directory: data.directory,
      })

      const project = fromRow(saved)
      yield* emitUpdated(saved)
      if (!ProjectV2.ID.isGlobal(projectID) && data.vcs?.type === "git") {
        yield* projectV2.commit({ store: data.vcs.store, id: data.repositoryID ?? data.id })
      }
      return { project, sandbox: data.vcs ? data.directory : worktree }
    })

    const discover = Effect.fn("Project.discover")(function* (input: Info) {
      if (input.vcs !== "git") return
      if (input.icon?.override) return
      if (input.icon?.url) return

      const matches = yield* fs
        .glob("**/favicon.{ico,png,svg,jpg,jpeg,webp}", {
          cwd: input.worktree,
          absolute: true,
          include: "file",
        })
        .pipe(Effect.orDie)
      const shortest = matches.sort((a, b) => a.length - b.length)[0]
      if (!shortest) return

      const buffer = yield* fs.readFile(shortest).pipe(Effect.orDie)
      const base64 = Buffer.from(buffer).toString("base64")
      const mime = FSUtil.mimeType(shortest)
      const url = `data:${mime};base64,${base64}`
      const saved = yield* db
        .update(ProjectTable)
        .set({ icon_url: url, time_updated: projectUpdatedAt() })
        .where(
          and(
            eq(ProjectTable.id, input.id),
            sql`coalesce(${ProjectTable.icon_url}, '') = ''`,
            sql`coalesce(${ProjectTable.icon_url_override}, '') = ''`,
          ),
        )
        .returning()
        .get()
        .pipe(Effect.orDie)
      if (saved) yield* emitUpdated(saved)
    })

    const list = Effect.fn("Project.list")(function* () {
      return (yield* db.select().from(ProjectTable).all().pipe(Effect.orDie)).map(fromRow)
    })

    const get = Effect.fn("Project.get")(function* (id: ProjectV2.ID) {
      const row = yield* db.select().from(ProjectTable).where(eq(ProjectTable.id, id)).get().pipe(Effect.orDie)
      return row ? fromRow(row) : undefined
    })

    const update = Effect.fn("Project.update")(function* (input: UpdateInput, scope?: UpdateScope) {
      const worktree = scope?.worktree
      // Windows routes and stored project rows can use different separators for the same worktree.
      const worktreeFilter = !worktree
        ? undefined
        : process.platform === "win32"
          ? eq(sql`replace(${ProjectTable.worktree}, ${"\\"}, '/')`, worktree.replaceAll("\\", "/"))
          : eq(ProjectTable.worktree, AbsolutePath.make(worktree))
      const projectFilter = and(
        eq(ProjectTable.id, input.projectID),
        scope && eq(ProjectTable.tenant_id, scope.principal.tenantID),
        scope && eq(ProjectTable.owner_user_id, scope.principal.userID),
        worktreeFilter,
      )
      const emptyIcon = scope?.defaultColor
        ? and(
            sql`coalesce(${ProjectTable.icon_color}, '') = ''`,
            sql`coalesce(${ProjectTable.icon_url}, '') = ''`,
            sql`coalesce(${ProjectTable.icon_url_override}, '') = ''`,
          )
        : undefined
      const result = yield* db
        .update(ProjectTable)
        .set({
          name: input.name,
          icon_url: input.icon?.url,
          icon_url_override: input.icon?.override,
          icon_color: input.icon?.color,
          commands: input.commands,
          time_updated: projectUpdatedAt(),
        })
        .where(and(projectFilter, emptyIcon))
        .returning()
        .get()
        .pipe(Effect.orDie)
      if (!result && emptyIcon) {
        // Another client already supplied an appearance. Return it without a write or an event.
        const existing = yield* db.select().from(ProjectTable).where(projectFilter).get().pipe(Effect.orDie)
        if (existing) return fromRow(existing)
      }
      if (!result) return yield* new NotFoundError({ projectID: input.projectID })
      const data = fromRow(result)
      yield* emitUpdated(result)
      return data
    })

    const initGit = Effect.fn("Project.initGit")(function* (input: { directory: string; project: Info }) {
      if (input.project.vcs === "git") return input.project
      if (!(yield* Effect.sync(() => which("git")))) throw new Error("Git is not installed")
      const result = yield* git(["init", "--quiet"], { cwd: input.directory })
      if (result.code !== 0) {
        throw new Error(result.stderr.trim() || result.text.trim() || "Failed to initialize git repository")
      }
      const { project } = yield* fromDirectory(input.directory)
      return project
    })

    const setInitialized = Effect.fn("Project.setInitialized")(function* (id: ProjectV2.ID) {
      yield* db
        .update(ProjectTable)
        .set({ time_initialized: Date.now(), time_updated: projectUpdatedAt() })
        .where(eq(ProjectTable.id, id))
        .run()
        .pipe(Effect.orDie)
    })

    const initState = yield* InstanceState.make(
      Effect.fn("Project.initState")(function* (ctx) {
        const unsubscribe = yield* events.listen((event) => {
          if (event.type !== Command.Event.Executed.type || event.location?.directory !== ctx.directory)
            return Effect.void
          const data = event.data as EventV2.Data<typeof Command.Event.Executed>
          return data.name === Command.Default.INIT ? setInitialized(ctx.project.id) : Effect.void
        })
        yield* Effect.addFinalizer(() => unsubscribe)
      }),
    )

    const init = Effect.fn("Project.init")(function* () {
      yield* InstanceState.get(initState)
    })

    const sandboxes = Effect.fn("Project.sandboxes")(function* (id: ProjectV2.ID) {
      const row = yield* db.select().from(ProjectTable).where(eq(ProjectTable.id, id)).get().pipe(Effect.orDie)
      if (!row) return []
      const data = fromRow(row)
      return yield* Effect.forEach(
        data.sandboxes,
        (dir) =>
          fs.isDir(dir).pipe(
            Effect.orDie,
            Effect.map((ok) => (ok ? dir : undefined)),
          ),
        { concurrency: "unbounded" },
      ).pipe(Effect.map((arr) => arr.filter((x): x is string => x !== undefined)))
    })

    const addSandbox = Effect.fn("Project.addSandbox")(function* (id: ProjectV2.ID, directory: string) {
      const row = yield* db.select().from(ProjectTable).where(eq(ProjectTable.id, id)).get().pipe(Effect.orDie)
      if (!row) throw new Error(`Project not found: ${id}`)
      const sandbox = AbsolutePath.make(directory)
      const sboxes = [...row.sandboxes]
      if (!sboxes.some((item) => sandboxKey(item) === sandboxKey(sandbox))) sboxes.push(sandbox)
      const result = yield* db
        .update(ProjectTable)
        .set({ sandboxes: sboxes, time_updated: projectUpdatedAt() })
        .where(eq(ProjectTable.id, id))
        .returning()
        .get()
        .pipe(Effect.orDie)
      if (!result) throw new Error(`Project not found: ${id}`)
      yield* emitUpdated(result)
    })

    const removeSandbox = Effect.fn("Project.removeSandbox")(function* (id: ProjectV2.ID, directory: string) {
      const row = yield* db.select().from(ProjectTable).where(eq(ProjectTable.id, id)).get().pipe(Effect.orDie)
      if (!row) throw new Error(`Project not found: ${id}`)
      const sandbox = sandboxKey(directory)
      const sboxes = row.sandboxes.filter((item) => sandboxKey(item) !== sandbox)
      const result = yield* db
        .update(ProjectTable)
        .set({ sandboxes: sboxes, time_updated: projectUpdatedAt() })
        .where(eq(ProjectTable.id, id))
        .returning()
        .get()
        .pipe(Effect.orDie)
      if (!result) throw new Error(`Project not found: ${id}`)
      yield* emitUpdated(result)
    })

    return Service.of({
      init,
      fromDirectory,
      discover,
      list,
      get,
      update,
      initGit,
      setInitialized,
      sandboxes,
      addSandbox,
      removeSandbox,
    })
  }),
)

export const use = serviceUse(Service)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    FSUtil.node,
    AppProcess.node,
    CrossSpawnSpawner.node,
    ProjectV2.node,
    ProjectDirectories.node,
    EventV2Bridge.node,
    RuntimeFlags.node,
    Database.node,
  ],
})

export * as Project from "./project"
