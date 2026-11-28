# Control-center capability depth

## ADDED Requirements

### Requirement: Frontend diagnosis exposes the checked source at the reported position

An exact syntax or template failure SHALL offer a bounded, keyboard-accessible excerpt from the analyzed source where the position can be reproduced. The excerpt SHALL offer a copyable file position when the source was read directly without position-changing normalization. Pasted or extracted text and results with unknown provenance SHALL omit an on-disk location. Changing the underlying file after the check SHALL leave the excerpt bound to the analyzed snapshot until the user runs the check again.

#### Scenario: Locate and recheck a malformed Vue directive

- **GIVEN** the diagnostic found a Vue template error in a complete file
- **WHEN** the user expands the excerpt
- **THEN** the reported character and nearby lines come from the analyzed snapshot
- **AND** the copied location matches the original file path and reported line and column
- **AND** a successful recheck updates the result and removes the former error excerpt

### Requirement: Session shell approval shows the effective execution scope

Before an Arforge V2 built-in shell action executes, its human-confirmation request SHALL show the exact command, canonical working directory and host-account execution scope. The session approval and Settings permission details SHALL read the same request. Clients SHALL render the scope only for a trusted human confirmation with the expected shell metadata. The executor SHALL resolve the directory again and fail before launching if its canonical path differs from the path in the pending request.

#### Scenario: Review, deny and approve commands from the session

- **GIVEN** a model requests a shell action in a relative working directory
- **WHEN** the user opens the request in Settings or the session
- **THEN** the user can read the command, the effective directory and the host-account execution scope
- **AND** the session offers one-time approval and denial
- **AND** denial leaves the target file untouched, while one-time approval runs the reviewed command once

### Requirement: Windows shell execution uses the reported sandbox preset

The Windows shell SHALL select BaseContainer only for the workspace-write preset when the host reports support and the shell is compatible. The read-only preset SHALL use the restricted low-integrity token and report its partial enforcement. Unrestricted execution SHALL keep the explicitly selected host preset. Implicit shell installation directories SHALL be attached only to BaseContainer launches. Explicit read-only dependency directories SHALL continue to require a full filesystem boundary.

#### Scenario: Read-only execution on a host with BaseContainer

- **GIVEN** a Windows host with an available BaseContainer backend and a normal workspace file
- **WHEN** an approved human action reads the file under the read-only preset
- **THEN** the read succeeds and the report identifies the restricted token and partial enforcement
- **AND** a write under the same preset is refused and leaves the file unchanged
- **AND** an automatic action requiring full enforcement stops before spawning

#### Scenario: Long shell output is retained

- **WHEN** a Windows shell process succeeds and exceeds the output line or byte limit
- **THEN** the tool shows a truncation notice and provides the path to the complete output

### Requirement: The Windows usage build can install its declared workspace dependencies

The workspace SHALL pass the standard Bun 1.3.14 frozen installation with the repository lockfile and configuration in an independent source directory. The official production packaging command SHALL build from those installed dependencies. Dependency reconciliation SHALL preserve existing resolved package versions when the workspace supports them.

Shell analysis SHALL load the locked Bash and PowerShell grammar WASM assets. Installation SHALL allow those assets to be used without building their unused native Node add-ons.

#### Scenario: Rebuild without any existing workspace node_modules

- **GIVEN** a verified copy of the workspace source and a directory with no node_modules
- **WHEN** Bun installs the declared dependencies with the frozen lockfile and the production Windows build runs
- **THEN** installation succeeds and the lockfile hash is unchanged
- **AND** the resulting executable passes packaged startup, shutdown, and the Settings navigation checks

### Requirement: Frontend diagnosis checks Vue templates separately from scripts

When diagnosing a complete Vue single-file component, the local frontend diagnostic SHALL validate any inline HTML template with the pinned official Vue DOM compiler and return a separate optional template result. A failed template SHALL mark the overall diagnosis unsuccessful even if script syntax passes. An unsupported preprocessor, external template or truncated sample SHALL be reported as incomplete. Diagnostics SHALL use the selected file's text and SHALL make no external requests, model calls, program execution or file writes.

#### Scenario: A valid script accompanies a malformed Vue directive

- **GIVEN** an on-disk Vue component contains a valid TypeScript script and a malformed directive expression
- **WHEN** the user runs frontend diagnosis from Settings
- **THEN** the script result remains passed and the template result locates the error at the original file's line and column
- **AND** the interface identifies the template and describes which expression to check
- **AND** rechecking the corrected file reports both checks passed with the corrected text's fingerprint

### Requirement: Settings can confirm an interrupted queued edit

Each Save from the queued prompt Settings editor SHALL include an edit request ID and the reviewed admission sequence and edit revision. The durable queue update event SHALL preserve the request ID when provided. A read-only receipt SHALL match the session, owner, message, admission sequence, and edit request ID. Existing updates and events without a request ID SHALL remain valid.

#### Scenario: The server saves the edit before the response is lost

- **GIVEN** two prompts are queued and the user saves a change to the first
- **WHEN** the update commits and its response is lost
- **THEN** Settings checks for the exact saved edit and refreshes the queue after confirmation
- **AND** both messages retain their admission sequence and position
- **AND** if the receipt check fails, the draft stays readable and Settings offers a read-only check
- **AND** the check does not submit the edit again

#### Scenario: A different request saves identical text

- **GIVEN** an edit does not commit and a different request saves identical text
- **WHEN** Settings checks the original edit receipt
- **THEN** the receipt is false and Settings refreshes before offering a new explicit Save
- **AND** the draft remains available and the saved content is visible for review

#### Scenario: The editor in the chat receives an uncertain response

- **GIVEN** a user edits a queued prompt from the chat queue while a reply is streaming
- **WHEN** the update commits and the transport loses its response
- **THEN** the editor checks the same durable receipt used by Settings and offers a read-only check if the first check fails
- **AND** Enter and the competing queue actions cannot submit another operation while the edit is unresolved
- **AND** confirmation consumes only the original submitted draft and keeps newer text and attachments intact
- **AND** a response from an earlier session or edit generation cannot change the current composer

### Requirement: The local operations page reads a completed PostgreSQL logical drill

The logical drill command SHALL bind its report to the name and SHA-256 of the archive it restored. When an adjacent plaintext backup manifest exists, the command SHALL check the archive and selected source database against it before creating a temporary database. Reports SHALL be published atomically next to the backup by default, after the row-count comparison and confirmed removal of the temporary database. An ad-hoc archive remains drillable, with current verification withheld until complete evidence is available.

#### Scenario: A verified archive is changed after a successful drill

- **GIVEN** an operator restored a logical archive into a temporary database and confirmed its cleanup
- **WHEN** the read-only operations page loads the matching manifest and drill report
- **THEN** it shows the archive integrity, recorded catalog check, encryption state, and compared table and row counts separately
- **AND** after the archive bytes change, refreshing shows a checksum mismatch and marks the drill as historical
- **AND** a missing table is a difference even when that table had zero rows
- **AND** a report without recorded counts, or with unequal source and restored totals, does not pass verification

### Requirement: Memory candidate review recovers a changed decision version

Candidate approval, rejection and activation SHALL require the reviewed version. Each successful decision SHALL advance that version, including when the host clock moves backward. A decision against an obsolete owned version SHALL use the existing HTTP conflict contract. The stale request SHALL leave the candidate and its audit trail untouched.

#### Scenario: Continue a review after another window approves

- **GIVEN** two windows reviewed the same candidate in the same workspace
- **WHEN** the first approves and the second attempts to reject the older version
- **THEN** the second window keeps its reason, clears the old confirmation, and presents an explicit action to review the latest version
- **AND** reading the current version sends no decision
- **AND** the second window can submit a new explicit rejection against the newly reviewed version
- **AND** the rejected candidate has an audit trail and remains outside active memory

### Requirement: Packaged Windows Desktop launches approved local MCP through its native sandbox

The Windows usage package SHALL include a hash-verified native helper independent of a developer Bun installation. The bundled Node sidecar SHALL probe its helper and apply the existing Windows sandbox policy to approved launches. A helper that is missing or fails the probe SHALL block sandboxed launches. A read-only dependency directory SHALL require full filesystem enforcement.

#### Scenario: Launch a Node entry in an approved external directory

- **GIVEN** the Windows host supports BaseContainer, the local MCP working directory is selected, and a separate dependency directory is explicitly read-only
- **WHEN** the user approves the fresh local MCP request
- **THEN** the configured entry completes the MCP stdio handshake and publishes its tools
- **AND** the dependency can be read, writes there and reads from unapproved siblings are denied
- **AND** disconnect removes the owned process and temporary state

#### Scenario: Review the local MCP startup request

- **GIVEN** an existing local MCP Action with a fresh approval, bound to its server and workspace
- **WHEN** the user activates the review action of the waiting service in the MCP list
- **THEN** the approval center shows the server, executable, working directory and read-only folders in the primary request content
- **AND** an empty read-only folder list is explicit
- **AND** rejection leaves the process unstarted
- **AND** the originating MCP list reflects the settled decision and allows a fresh connection after rejection
- **AND** only a one-time decision on the exact pending request permits starting the process

### Requirement: Native Windows cleanup is ready before a local process starts

The native Windows launcher SHALL start its owned cleanup worker through the same executable. Workspace temp creation SHALL immediately establish cleanup ownership. The launcher SHALL start the requested process only after the cleanup bridge confirms process creation and exits. If bridge startup fails, the launcher SHALL report failure and remove its own temp and profile state.

#### Scenario: A local MCP configuration supplies its own shell environment

- **GIVEN** the executable and workspace have been approved
- **WHEN** the child receives a missing or overridden `ComSpec`
- **THEN** the cleanup worker still starts through the launcher executable
- **AND** the original requested command and filesystem policy remain in effect
- **AND** completion removes the per-run directory and preserves existing workspace files

### Requirement: Find delegated results from the Team settings entry

#### Scenario: Navigate to a result for the current workspace

- **GIVEN** a parent Session with a resolved workspace and a durable child result
- **WHEN** the user selects the delegated-results action in Team and Subagents
- **THEN** Settings opens Personal Workspace and focuses its existing delegated child runs section
- **AND** it shows the authoritative child receipt and existing session link without a new delegation or control request
- **AND** the pending focus expires if the source Session, workspace, or selected Settings tab changes

### Requirement: Runtime snapshot requests belong to the active source

The workbench SHALL obtain a runtime snapshot through the existing scoped read endpoint. Changing the SDK, workspace, or location readiness SHALL retire the previous request and clear the previous source's records. The newly ready source SHALL be able to load without waiting for a retired transport. Closing the view SHALL abort its read. A retired result or error SHALL NOT modify the active snapshot or its request status.

#### Scenario: Switch while the snapshot is outstanding

- **GIVEN** the snapshot read for workspace A has not settled
- **WHEN** the workbench switches to workspace B
- **THEN** A has an aborted signal and B issues its own scoped snapshot immediately
- **AND** a late A failure or result causes no new dispatch and changes neither the data nor the status from B

### Requirement: Capability mapping resolves the selected operation and its contract

Capability mapping SHALL use a stable identity for each group and action boundary, including when two records share a feature name. The table SHALL search the generated operation name, HTTP verb and route pattern. The displayed route SHALL be generated from the same protocol contract as the Promise client. Source review SHALL apply to the exact method. A mapped method without a separate review SHALL retain that status independently of registration. A feature shortcut SHALL open its associated existing surface, and a session shortcut SHALL require the originating session. Inspecting a mapping SHALL NOT invoke the mapped operation.

#### Scenario: The same feature has a query and action group

- **WHEN** the developer opens the background job action group or searches for its create route
- **THEN** its detail SHALL display the actual action methods and the generated create route
- **AND** its navigation action SHALL open the current session's automation page

### Requirement: Local diagnostics identify checked content

The diagnosis result SHALL provide an optional SHA-256 digest for a successfully extracted text sample. The digest SHALL cover the UTF-8 representation of the exact normalized and bounded text supplied to the analyzer. A truncated sample SHALL keep the existing incomplete indication. A missing or unreadable source SHALL have no digest. The component SHALL be usable with an older response without the optional field.

#### Scenario: The same file is edited between checks

- **GIVEN** a completed diagnostic of a local text file
- **WHEN** the file is edited in the same workspace and checked again
- **THEN** the second result shows the updated status and digest calculated from the text in that response
- **AND** the first result identifies its own original content

### Requirement: Inline diagnostic positions stay accurate without scanning preceding text for every character

The JavaScript inspection SHALL track line numbers during its pass. Inline HTML reports SHALL map the script line to the original source location, including CRLF lines and escaped newlines. Existing finding codes, severity and local-only operation SHALL be preserved.

### Requirement: Scheduled message failures can be reviewed and retried in the session

The scheduler SHALL persist an actionable failed state when a claimed dispatch encounters an unexpected defect and persistence remains available. A busy session SHALL retain its prior eligibility. Both successful and failed settlement SHALL match the active lease token and revision. Retrying an uncertain delivery at the same revision SHALL reuse the same durable input identifier. The session UI SHALL identify whether a message is waiting, was sent to the session, or failed to be sent. An idle session with a failed schedule SHALL expose the existing confirmed retry action.

#### Scenario: A dispatch defect leaves a retryable schedule

- **WHEN** a caught defect occurs after a scheduled prompt is claimed
- **THEN** the schedule becomes failed with a public error and cleared lease, and the scheduler continues polling other schedules
- **AND** a successful retry at the same revision admits one input and clears the error

#### Scenario: An older attempt finishes after recovery assigns a new lease

- **WHEN** recovery replaces an expired attempt and the older attempt returns
- **THEN** neither successful nor failed settlement by the older lease may overwrite the current claim
- **AND** the current lease can settle the schedule with one durable input for that revision

### Requirement: Standalone script diagnosis distinguishes language syntax from structural heuristics

JavaScript diagnosis SHALL use the grammar corresponding to the saved JavaScript, JSX, TypeScript, or TSX filename. It SHALL parse bounded source without running it. Syntax errors SHALL report a 1-based line and column, while incomplete input SHALL be indicated explicitly. Receipts without the optional syntax field SHALL remain readable. Full project compilation has an independent contract.

### Requirement: Frontend diagnosis identifies actual scripts and resource references

Frontend diagnosis SHALL parse HTML structure to identify active script and stylesheet elements. Comments, text elements, inert HTML template contents and unrelated attributes SHALL NOT contribute resource references. A classic inline script SHALL be checked as a script, a module as a module, and a recognized Vue single-file component script using its declared JS, JSX, TS or TSX grammar. Inline syntax findings SHALL reference the original file location. Truncated input and unsupported Vue script languages SHALL report incomplete checks.

#### Scenario: Inline script grammar and asset scope are visible

- **WHEN** an HTML file contains a valid regex literal and a script lookalike inside a comment or textarea
- **THEN** the inline script check SHALL pass and the asset preview SHALL omit the lookalike URL
- **WHEN** a real inline assignment is syntactically invalid
- **THEN** the frontend result SHALL identify its line and column without running the script or requesting a URL

#### Scenario: Balanced delimiters still contain a syntax error

- **WHEN** a workspace file containing an incomplete assignment with balanced delimiters is checked
- **THEN** the response includes the syntax position, checked text digest, and zero model calls
- **AND** the result displays the location where the user should begin looking

### Requirement: Personal automatic tasks run with their owner even when the session panel is closed

In authenticated users mode the server SHALL discover accounts with an active, verified identity and active tenant membership in bounded pages. The worker SHALL recheck the membership and perform discovery and execution of jobs under the original tenant and user. The worker SHALL use the existing job schedule, approval, budget and credential checks, execution leases and durable occurrences. Discovery SHALL use the application database role and SHALL preserve tenant and project access rules. Browser visits and session cookies SHALL be unnecessary for background dispatch. The private/server-local mode SHALL continue to dispatch local jobs.

#### Scenario: Dispatch an approved job with all browser sessions closed

- **GIVEN** two unrelated owners each created a job in their own session
- **WHEN** one due job is approved and the other remains pending or the owner's membership is suspended
- **THEN** the worker dispatches the eligible occurrence under its original owner and stores its result
- **AND** the worker makes no admission for the ineligible owner or job
- **AND** a later authenticated read can verify the original job and run identifiers without access from the other tenant

#### Scenario: More than one worker observes the same due revision

- **WHEN** two workers contend to start the same original occurrence
- **THEN** one claimant owns the execution lease and the other does not start a runner
- **AND** retries reconcile against the original durable occurrence identity

### Requirement: Older job history cannot hide an eligible task

Personal Job reads SHALL select current records for the requested owner, session and state before applying their response limits. A background scan SHALL apply owner, session access, lifecycle and time eligibility before applying its per-turn bound. Bounded selection SHALL use a deterministic keyset and continue after an attempt that cannot run yet. Durable event replay and the existing claim, approval and lease checks SHALL remain authoritative.

#### Scenario: A later job remains discoverable after more than 500 histories

- **GIVEN** one owner has more than 500 historical jobs in another session
- **WHEN** that owner opens the session containing a later job and the job becomes eligible
- **THEN** the session-scoped list contains it and the service can dispatch it without a browser or explicit dispatch request
- **AND** its original occurrence has one durable input and one matching result

#### Scenario: Background maintenance takes its bounded page after eligibility

- **GIVEN** an old history includes completed, archived, future, or inaccessible jobs
- **WHEN** an eligible recurrence or expired execution lease is evaluated
- **THEN** only still-owned eligible jobs can use that poll's transition limit

#### Scenario: An expired execution has an unreadable original result

- **GIVEN** two expired runs share one owner and the first original-result read fails
- **WHEN** bounded recovery runs more than once
- **THEN** recovery continues to the second job, leaves the first intact, and can revisit the first after the original-result read becomes available

### Requirement: Recurring personal jobs use the selected calendar and show the next run

The Personal Jobs form SHALL offer a monthly preset and show the next matching instant in the saved IANA timezone before creation. An expression with no matching date SHALL be rejected. The scheduler SHALL calculate the next eligible wall-clock time across monthly, annual, and leap-day gaps. A completed occurrence SHALL retain its result while waiting for the next slot. On a missed calendar interval, one eligible occurrence MAY be admitted and the schedule SHALL continue from the next future slot. Older schedules with no usable future date SHALL stop with a visible explanation and their existing result intact. The worker SHALL continue making progress on other eligible jobs for that owner.

#### Scenario: A beginner saves a monthly task

- **WHEN** the user chooses the first of every month at 09:00
- **THEN** the form shows the next local date and time with the timezone and the stored job displays the same schedule
- **AND** after the first real run, the following calendar date is stored without creating a second occurrence for the consumed slot

#### Scenario: An older expression cannot recur

- **WHEN** a historical completed or failed job has no matching future date
- **THEN** its recurrence stops, the previous result remains readable, and a different due job for that owner can run

### Requirement: A replacement worker preserves the previous personal task and its evidence

Personal Job recovery SHALL check the original durable run and input before spending a new attempt. If a provider may have accepted a request and the original outcome or usage is unresolved, recovery SHALL keep the job paused, preserve the attempt count, and present a plain-language review state. Resume SHALL check the original evidence and SHALL reject while the request remains unresolved. If the original terminal checkpoint has already committed, a replacement worker MAY finalize the exact recorded run without admitting a new attempt or sending a new provider request.

#### Scenario: A worker dies while the provider is responding

- **WHEN** a live worker dies after the original request enters the durable dispatch phase
- **THEN** the surviving worker waits for the job lease to expire and places the same input and job on hold
- **AND** the user sees a review state and the next action without internal paths or stacks

#### Scenario: The result is already recorded when the worker dies

- **WHEN** the original input and terminal checkpoint are committed but finalization is interrupted
- **THEN** a replacement worker can finish the recorded attempt and publish its result with the original run and input identifiers, even if the attempt allowance has been used

### Requirement: An authenticated personal task stops when its execution loses access

The background runner SHALL check the original account, tenant membership, session access and execution lease. It SHALL recheck access before new provider or tool handoffs. If access is lost, it SHALL interrupt the active execution generation, avoid publishing buffered result text as a completed response, and prevent further personal task result commits. Ordinary queue operations SHALL preserve the pending input for the job's own runner. Effects already accepted by an external service are subject to that service's cancellation semantics.

#### Scenario: The account is disabled with an active provider response

- **GIVEN** the task has one original input and is waiting on a provider stream
- **WHEN** the account or tenant membership is revoked
- **THEN** the runner aborts the stream, keeps the original input, and does not write a successful job result
- **AND** an unrelated owner can still complete a task on the same service

### Requirement: Manual checkpoint conversation and input queue boundary

Creating a manual checkpoint SHALL record the visible conversation position and the latest admitted input position for the same owned session. Checkpoint creation SHALL serialize with queue admission. Rewinding SHALL archive visible messages after the conversation position, remove pending inputs admitted beyond the input position, and retain pending inputs already present when the checkpoint was created. A previously admitted input promoted after the checkpoint is part of the archived turn. A historical checkpoint without an input position SHALL continue to use its stored conversation position for the queue.

#### Scenario: A user reviews the effect before confirming

- **GIVEN** one pending input at checkpoint creation and another admitted later
- **WHEN** the user previews the checkpoint
- **THEN** the preview SHALL identify the checkpoint and report the counts of messages to archive, pending inputs to remove, and pending inputs to keep
- **AND** after confirmation the durable result SHALL report how many pending inputs were removed

#### Scenario: The queue changes after the preview

- **WHEN** the input queue or conversation changes before confirmation
- **THEN** a confirmation carrying the prior revision SHALL be rejected before archive or queue writes
- **AND** the interface SHALL direct the user to preview again

### Requirement: Remote MCP protocol selection and verified skill preview

A remote service SHALL offer an explicit MCP 2026-07-28 Streamable HTTP setting. Existing configurations without a version SHALL continue to use compatibility mode unless an inherited version applies. Saving compatibility mode SHALL override an inherited protocol version without changing other sources. The dated setting SHALL discover capabilities at the configured endpoint and SHALL fail visibly if that protocol is unavailable. A tool invocation SHALL follow the active connection scope and the existing authorization gateway for its specific tool definition.

#### Scenario: A user previews a skill from a connected server

- **WHEN** a user opens a connected service and chooses to read its remote skills
- **THEN** the interface SHALL show availability and identify the originating service for the selected skill
- **AND** the preview SHALL display literal file text only after the selected generation, manifest digest and file digest have all been verified
- **AND** the user SHALL be able to refresh the catalog after a connection replacement or failed verification

#### Scenario: The server has no Skills extension or replaces its manifest

- **WHEN** the service does not advertise the extension, it SHALL be presented as unavailable for skill listing without requesting remote skill contents
- **WHEN** service access is revoked, the connection generation changes, or the supplied bytes fail verification, the preview SHALL fail closed and SHALL avoid exposing a prior selection as current

### Requirement: Local MCP approval restores one actionable request after a reload

The local connection SHALL enter its existing authorization gateway before launching a process. A reloaded instance SHALL present one actionable approval for the exact source. An interrupted attempt that never reached durable approval MAY be cancelled before a new request after an exact state and lease check. The original history SHALL remain available. An established pending action SHALL be reused across reload and its retired visible request SHALL reject late responses.

#### Scenario: The instance terminates before requesting durable approval

- **WHEN** the prior launch stops before the awaiting-approval transition and recovery finds its ungranted exact action without a live lease
- **THEN** recovery SHALL record the cancelled attempt, present one actionable approval, and start zero processes until valid approval
- **AND** a competing committed approval SHALL take precedence over a stale recovery snapshot

### Requirement: A dated remote MCP connection can run an explicitly authorized background task

The connection editor SHALL allow an owner to enable background tasks for an MCP `2026-07-28` remote connection. Arforge SHALL advertise Tasks only on an individually authorized tool call on a ready service that declares the extension. A regular result SHALL still use the tool's exact output contract. A task receipt SHALL bind the exact action, session owner, source and reviewed tool. Its encrypted reference SHALL be recorded before observation. Remote task identifiers SHALL stay within the protected runtime.

#### Scenario: The service requests input while the task is running

- **WHEN** an owned task requests a supported form while the conversation is open
- **THEN** the exact tool card SHALL show the current input request, with keyboard access and clear labels
- **AND** an explicit, approved input decision SHALL send at most one update for that request key
- **AND** an unsupported, revoked, expired or superseded request SHALL send zero updates

#### Scenario: The owner requests remote stop

- **WHEN** the owner confirms a current stop request
- **THEN** Arforge SHALL record a separately authorized operation and send at most one cancellation request
- **AND** an acknowledgement SHALL be presented as stop requested until a fresh authoritative status establishes the outcome

#### Scenario: The host restarts after receiving a task reference

- **WHEN** the same owner returns to the same authorized source after restart
- **THEN** Arforge SHALL check the persisted reference and request only status
- **AND** a missing reference, changed authorization or unverifiable result SHALL remain unresolved without another tool call

### Requirement: Compare current evolution audit history with a saved checkpoint

An authorized owner SHALL be able to download the latest verified position and digest for each of their evolution audit chains. The file SHALL omit raw ownership identifiers, actor names, reasons and event bodies. The interface SHALL explain that comparison relies on a trusted checkpoint saved separately. Both capture and comparison SHALL read the authenticated owner's audit without changing it. The UI SHALL reject invalid or oversized checkpoint files before submission, and the server SHALL validate the supplied checkpoint format and ownership scope.

#### Scenario: The owner reopens the audit with their saved file

- **WHEN** each saved position contains the recorded digest and the current audit has no additional records
- **THEN** report a match with the saved and current record counts
- **WHEN** each saved position matches and the current audit contains additional valid records
- **THEN** report that all saved records remain and provide both record counts
- **WHEN** a saved position is absent or its digest differs
- **THEN** report a checkpoint mismatch even if all current records pass their own hash check
- **AND** when comparison finds a different count, a mismatch or an invalid chain, refresh the visible audit timeline for the same source

### Requirement: Browse and count the full owned evolution candidate inventory

The status summary SHALL count all scoped candidates by their current state. The existing candidate endpoint SHALL retain its default updated order for legacy callers. The workbench SHALL offer creation-ordered pages with title, target, candidate ID and status filters applied before pagination. The continuation position SHALL include a timestamp and a unique tie-breaker and SHALL be valid only for the same account and filter. A stale response after a source change SHALL leave the new source's list untouched.

#### Scenario: The oldest enabled strategy predates hundreds of recent candidates

- **GIVEN** an owned enabled strategy older than 500 candidate records
- **THEN** the total and the filtered list SHALL include it, and a title search SHALL find it
- **AND** preview, actual context preparation and conflict evaluation SHALL examine enabled strategies independently of the browsing page
- **AND** the user SHALL see which strategies the preview would inject and be able to inspect the exact text

### Requirement: Export a completed run for offline trace inspection

The Runtime Insight run detail SHALL provide an explicit read-only action to download an OTLP/JSON document reconstructed from the selected session run's persisted evidence. The session and run binding SHALL be authorized before replay. The document SHALL contain generated trace identifiers, verified timestamps and bounded status attributes. It SHALL omit original runtime identifiers, user or tool content, paths and credentials. Other owners' runs and mismatched session/run pairs SHALL return the same missing result.

#### Scenario: The owner exports a run with an observed action

- **WHEN** the owner exports a run with a recorded finish and an action with a recorded observation inside the run interval
- **THEN** the download SHALL contain one root span linked to the observed action by the exported parent identifier
- **AND** repeated exports of the same evidence SHALL return the same identifiers and timestamps
- **AND** if an action lacks the needed interval or the action inspection limit is reached, the interface SHALL explain the missing coverage
- **AND** leaving the current source or run SHALL retire a pending download

### Requirement: Explicit time zones for session scheduled prompts

Session scheduled prompts created from the UI SHALL store a named IANA time zone. Daily and weekday rules SHALL support a local time picker, and other rules SHALL remain editable as five-field Cron. The session-scoped preview SHALL show the next matching wall time before dispatch jitter without mutating the schedule. The list SHALL display the recorded time zone and render saved dispatch times in that zone.

#### Scenario: A remote user schedules a weekday prompt

- **WHEN** the user selects weekdays at 09:15 in America/New_York
- **THEN** the server SHALL calculate the next match in New York, independent of its own time zone
- **AND** a nonexistent local minute SHALL be skipped and a repeated local minute SHALL match only its first occurrence

#### Scenario: An older schedule has no stored time zone

- **WHEN** an existing unzoned schedule is read or patched without a time zone
- **THEN** its server-local rule SHALL remain in effect and the UI SHALL identify the schedule as legacy

#### Scenario: The authenticated server reaches an account's scheduled time

- **WHEN** a plan becomes due while its verified owner has an active tenant membership
- **THEN** the hosted worker SHALL use that exact tenant and user scope to claim the plan and admit the prompt through the session queue
- **AND** expired plans and rows owned by another account SHALL be excluded from the claim
- **AND** startup account discovery SHALL preserve non-durable plans created at or after the current server started

#### Scenario: A local trigger shares the session's schedule

- **WHEN** the user edits a local trigger in the session automation settings
- **THEN** the ordinary editor SHALL open that trigger's schedule with the saved time zone and revision
- **AND** a confirmed immediate run SHALL carry the reviewed revision through the session schedule run endpoint
- **AND** a schedule edit SHALL preserve an intervening claim or state transition
- **AND** the advanced editor SHALL load writable parameters only and bind local updates to the revision it opened
- **AND** the local trigger API SHALL use the same calendar calculation, jitter and lifetime as scheduled prompts

#### Scenario: The user wakes a run that is waiting

- **WHEN** the wait panel displays the reason, remaining time and checks for an active wait
- **THEN** confirming Wake SHALL submit only the ID issued for the current session's wait
- **AND** an accepted wake request SHALL refresh the active state and direct the user to the session for execution results
- **AND** a temporary read failure after acceptance SHALL allow a read retry for that wait without replaying the wake request

### Requirement: Read back saved feedback from the current session

Session Feedback SHALL show saved feedback from the current account, workspace location and session. The newest page SHALL load independently of the submission form. Users SHALL be able to refresh or load earlier records. The view SHALL show the stored, redacted text and its category, rating and creation time. The existing workspace-wide list SHALL remain available.

#### Scenario: A save acknowledgement is lost

- **WHEN** the service saves a submission and the response is lost
- **THEN** the draft SHALL remain available and an explicit retry of the same input SHALL keep its original request identity
- **AND** refreshing history SHALL be read-only and show the confirmed stored submission exactly once

#### Scenario: A read is interrupted or the active session changes

- **WHEN** a history read fails or returns after its location or session is no longer selected
- **THEN** it SHALL neither overwrite the draft nor replace the current source's history
- **AND** a failed read for the active source SHALL allow an independent retry

### Requirement: Preserve cancelled prerequisites during terminal-task cleanup

Terminal-task cleanup SHALL keep cancelled prerequisites of active tasks, including cancelled ancestors that lead to an active task through a retained cancelled prerequisite. The Settings list and confirmation SHALL explain which records are kept. A reviewed batch that includes a protected prerequisite SHALL fail atomically. The terminal cleanup route without reviewed targets SHALL clear eligible finished records and return the count actually removed.

#### Scenario: A cancelled prerequisite still blocks a task

- **WHEN** the user clears finished tasks after a prerequisite has been cancelled
- **THEN** unrelated finished tasks may be removed while the cancelled prerequisite and active dependency remain
- **AND** the dependent task SHALL remain ineligible for claim until its prerequisites are met or the user explicitly changes its dependencies

