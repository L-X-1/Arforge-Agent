# Durable workflow graphs

Arforge uses a hybrid execution model:

- Graph orchestration selects eligible nodes, enforces dependencies and
  conditions, records state, and coordinates approval or recovery.
- The existing Agent Loop executes each `agent` node. Graph execution does not
  replace model configuration, reasoning effort, tools, or permission policy.

Definitions are data-only JSON files under `.arforge/workflows/`. Schema
version 1 remains compatible. Schema version 2 adds:

- `kind`: `agent`, `approval`, or `checkpoint`
- `access`: `read`, `write`, or `none`
- `max_attempts`: automatic retry limit from 1 to 5
- `when`: a safe terminal-status condition over a declared dependency

## Concurrency safety

Every graph run operates on one workspace. Arforge therefore applies a
reader/writer policy:

- independent `read` nodes may run concurrently within the effective limit. `max_parallel` is a requested upper bound; without qualifying scheduling evidence the current CLI documents an effective limit of one. [CLI options](../packages/arforge/src/cli/cmd/workflow.ts)
- read nodes are forced through Plan mode, regardless of the run's write
  permission;
- `write` nodes use an exclusive workspace lane and never run concurrently;
- approval and checkpoint nodes do not call the model.

This enables useful parallel inspection without introducing concurrent file
write races or reducing model reasoning settings.

## Lifecycle

The current workflow adapter records graph definitions, node projections and workflow events in a run checkpoint. The Core `DurableRun` aggregate owns the lease, budget, status and recovery decisions. Desktop and CLI controls operate on that run through the typed API. The adapter also coordinates workspace write access. [Current workflow adapter](../packages/core/src/analysis/durable-workflow.ts) · [Run lifecycle](../packages/core/src/runtime/durable-run.ts)

The earlier table-backed runtime used `workflow_graph_runs`, `workflow_graph_nodes` and `workflow_graph_events`. Those tables and historical SQLite graph files remain relevant when investigating or importing old records. [Legacy implementation](../packages/core/src/analysis/workflow-graph.ts) · [Current data and deployment design](DATA_AND_DEPLOYMENT_DESIGN.md)

A run supports:

- pause and resume;
- cooperative cancellation after active node calls settle;
- explicit approval or rejection;
- automatic retry;
- retry from one failed node with optional downstream reset;
- restart recovery from an interrupted node;
- ordered, bounded audit events.

CLI examples:

```text
arforge workflows list
arforge workflows validate .arforge/workflows/engineering_delivery.json
arforge workflows run .arforge/workflows/engineering_delivery.json --report .arforge/reports/preview.json
arforge workflows run .arforge/workflows/engineering_delivery.json --execute --report .arforge/reports/run.json
arforge workflows runs
arforge workflows status <run-id>
arforge workflows approve <run-id> approval "Reviewed"
arforge workflows retry <run-id> verify
arforge workflows pause <run-id>
arforge workflows resume <run-id>
arforge workflows cancel <run-id>
```

`workflows run` is an argv-compatible spelling of the typed `workflow run`
owner. Without `--execute` it writes a deterministic preview report; with
`--execute` it starts the durable graph through the same HTTP/SDK operation and
waits for completion, pause, or approval. A relative `--report` path must stay
inside the selected workspace; if omitted, the report is stored under the
profile data directory. The command never invokes the retired Python workflow
executor or creates a second graph journal.

The desktop workbench uses the product HTTP/SDK contract for workflow operations. [System design](SYSTEM_DESIGN.md)

## PostgreSQL activation and legacy import

Schema changes are owned by TypeScript Core and require an administrative
connection. The `arforge_app` runtime role intentionally has no schema-create
permission.

For a current deployment, check the Core migration ledger for the selected database and follow the [PostgreSQL runbook](CORE_POSTGRES_RELEASE_RUNBOOK.md). The historical table migration used a `.pending-admin` marker during an earlier deployment. It is not a setup step for the current run-checkpoint design.

When maintaining a legacy database, examine the [SQLite importer](../scripts/import_workflow_graph_sqlite.py) and its target schema. Start with the default preflight and a verified backup. Its explicit `--apply` mode writes the legacy target schema; it does not by itself translate a legacy graph into a current run checkpoint.

The importer is one-way and transactional. It opens SQLite read-only, refuses a
different target record with the same run ID, is idempotent for identical
records, and re-reads every imported run to verify a SHA-256 fingerprint before
commit. It never deletes the source database.
