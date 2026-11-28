# Database deployment and recovery

This guide covers TypeScript product storage, retained Python databases and historical operations records. Start with the [current data model and deployment design](DATA_AND_DEPLOYMENT_DESIGN.md) to identify the store for your feature. For a private Core PostgreSQL deployment, follow the [Core release runbook](CORE_POSTGRES_RELEASE_RUNBOOK.md).

## Local desktop release

TypeScript Core opens a channel-specific SQLite database in its data directory when the process selects SQLite. An explicit `ARFORGE_DB` can select a SQLite file or `:memory:` for an isolated test. When that override is absent and `ARFORGE_DB_URL` uses a PostgreSQL scheme, Core connects to PostgreSQL. This choice applies to the desktop's TypeScript backend as well. [Dialect selection](../packages/core/src/database/dialect.ts) · [Product database path](../packages/core/src/database/database.ts)

For retained Python consumers, local mode is configured with:

```text
ARFORGE_DATABASE_MODE=local
```

Any explicit URLs consumed by Python in local mode must use SQLite. Examples of legacy profile files include:

- `$ARFORGE_HOME/learning.db`
- `$ARFORGE_HOME/multiagent.db`
- `$ARFORGE_HOME/state/bridge_state.db`
- `$ARFORGE_HOME/state/bridge_tasks.db`
- `$ARFORGE_HOME/state/feedback.db`
- `$ARFORGE_HOME/workflows/graph-runs.sqlite3` (local/test Workflow Graph only)

The product session history lives in the Core database. The listed legacy files have separate consumers and backup requirements. Use a dedicated local profile for a single-host SQLite installation.

## Server or team release

Set:

```text
ARFORGE_DATABASE_MODE=server
ARFORGE_DB_URL=postgresql://...
ARFORGE_MULTIAGENT_DB_URL=postgresql://...
```

For TypeScript Core, configure the main PostgreSQL URL and leave the SQLite override unset. For Python consumers in server mode the main URL is required; the multi-agent URL can be set explicitly or derived from the main database name with an `_ma` suffix. A PostgreSQL connection failure does not trigger an automatic switch to SQLite. [Python URL resolution](../arforge/database/config.py)

## Schema lifecycle

Run the credential-redacted, read-only topology check before any migration:

```powershell
.\.tools\bun-1.3.14\bun.exe run db:topology:preflight
```

It uses PostgreSQL's official `psql` client, prints database targets without
credentials, and does not create schemas or change rows. A private machine
audit on 2026-07-28 recorded:

- main `arforge`: 45 physical/visible public tables, application role
  `arforge_app`, no public-schema CREATE privilege;
- derived `arforge_ma`: three physical tables (Alembic ledger plus two
  multi-agent tables), but zero tables visible or writable to `arforge_app`;
- main Workflow Graph tables: 0 of 3 installed;
- administrator connection: not configured.

The exact alternatives and required approvals are recorded in
`specs/postgres-topology-decision.json`. The owner selected the recommended
separate `arforge_ma` database on 2026-07-28. The audit identified a grant repair for that deployment. Inspect the selected target and its migration ledger for present-day status.

The unified TypeScript product database is versioned by Core through
`arforge_schema_migration`. In PostgreSQL deployments, the least-privilege
`arforge_app` role may read and write granted product tables but cannot create
schemas or apply pending migrations. An administrator applies reviewed
migrations with:

```powershell
$env:ARFORGE_DB_ADMIN_URL = "postgresql://<admin>@127.0.0.1:5432/arforge"
bun --cwd packages/core run db:migrate:postgres
Remove-Item Env:ARFORGE_DB_ADMIN_URL
```

Startup fails closed when the embedded Core schema version is newer than the
database. It never grants schema privileges to the application role.

Python-owned ORM databases that remain inside bounded capability modules are
upgraded through Alembic. An empty database is migrated from the baseline. A
compatible pre-Alembic database is stamped and upgraded; a partially compatible
schema must be restored or repaired explicitly. Product Session, Goal, Task,
Prompt Queue, Feedback and Workflow Graph state must not be dual-written into
those legacy stores.

The local Bridge, task, and feedback stores record independent component
versions in `arforge_local_schema`. A binary refuses to open a database created
by a newer unsupported schema.

### Workflow Graph convergence

Current workflow execution records the graph and node projection in a `DurableRun` checkpoint. The run owns the lease, budget and recovery state. The older SQL graph tables and SQLite import procedure belong to the migration path; the importer reads legacy SQLite data and writes its target only when explicitly applied. [Current workflow owner](../packages/core/src/analysis/durable-workflow.ts) · [Legacy store](../packages/core/src/analysis/workflow-graph.ts) · [Legacy importer](../scripts/import_workflow_graph_sqlite.py)

## Backup and restore

For the current Core product, use the [encrypted PostgreSQL backup and recovery procedure](CORE_POSTGRES_RELEASE_RUNBOOK.md). The command spellings below describe the **historical Python CLI**. The unified TS CLI marks these legacy maintenance commands as unavailable. [Current command handling](../packages/arforge/src/cli-main.ts)

Historical single-database commands:

```text
arforge db-backup [path]
arforge db-verify <path>
arforge db-restore <path>
```

PostgreSQL uses custom-format `pg_dump`/`pg_restore`. SQLite uses the SQLite
online backup API and runs `PRAGMA integrity_check` before publishing or
restoring an image.

Historical SQLite profile commands:

```text
arforge profile-backup [path]
arforge profile-verify <path>
arforge profile-restore <path>
```

Profile archives contain a versioned manifest, the relative path and size of
every database, and a SHA-256 digest for every verified SQLite snapshot.

Stop the Desktop application before a profile backup or restore. The profile
writer lock prevents a multi-database snapshot while the Sidecar can still
change cross-database state. Restore stages and validates data before
replacement and rolls back already replaced files if a later replacement
fails. Single-database SQLite backups continue to use the online backup API.

Keep backups outside `$ARFORGE_HOME`; clearing or uninstalling a local profile
may remove files inside that directory.

## Automated private PostgreSQL backups

Run one verified backup:

```powershell
.\.venv\Scripts\python.exe scripts\postgres_private_backup.py
```

The default destination is
`$HOME/ArforgeBackups/PostgreSQL`, outside the application profile. Every dump
gets a JSON manifest containing its size, SHA-256 digest and successful
`pg_restore --list` catalog check.

Register a daily Windows task (the default is 03:00 with 30-day retention):

```powershell
powershell -ExecutionPolicy Bypass `
  -File scripts\register_private_postgres_backup_task.ps1 `
  -DailyAt 03:00 `
  -RetentionDays 30
```

The scheduled task runs with `--administrator` for a complete dump. In the
private `$HOME/.arforge/.env` file, set `ARFORGE_DB_URL` for the application
database and `ARFORGE_DB_ADMIN_URL` for a separate PostgreSQL role on the same
host and port. The backup uses the database named by `ARFORGE_DB_URL`.
Keep both URLs in the private file so the scheduled task can read them without
including passwords in its arguments. Retention pruning runs after the new
backup has been created and verified.

## Disposable PostgreSQL restore drill

Set an administrative URL in the current process. Do not put it on the command
line or commit it:

```powershell
$env:ARFORGE_DB_ADMIN_URL = "postgresql://postgres:<password>@127.0.0.1:5432/postgres"
.\.venv\Scripts\python.exe scripts\postgres_restore_drill.py `
  "$HOME\ArforgeBackups\PostgreSQL\arforge-<timestamp>.dump"
Remove-Item Env:ARFORGE_DB_ADMIN_URL
```

The drill requires `psql` alongside `pg_restore`. It refuses cross-server
restores and restores to a randomly named `arforge_restore_drill_` database.
The application URL selects the source database. The maintenance connection
performs the comparison and needs permission to read all rows in source and
restored ordinary tables, including partition leaves. If PostgreSQL would
filter the rows by policy, the drill exits without publishing a result.
The comparison uses a read-only snapshot of the source taken during the drill,
so updates after the backup can appear as differences. The report records table
names and counts. The temporary database and drill-only connections are removed
in a `finally` block.

In desktop Settings, open **Database and local operations** and select
**PostgreSQL backup** to see the latest archive filename. The panel reads
the Windows encrypted store under `%LOCALAPPDATA%\Arforge\backups\postgresql`
and the scheduled plaintext store under `$HOME/ArforgeBackups/PostgreSQL`.
The **Recovery drill** card shows the result bound to the selected archive.
A configured `ARFORGE_BACKUP_DIRECTORY` selects that directory instead of the
two defaults.

Historical acceptance evidence for this procedure (2026-07-27):

- PostgreSQL custom dump size: 723,028 bytes;
- backup catalog verification: passed;
- restored public tables: 45;
- exact per-table row-count differences: 0;
- disposable restore database cleanup: confirmed.
