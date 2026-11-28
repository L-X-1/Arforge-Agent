# Feedback acceptance

The production component and OperationsApi request adapter run against an isolated memory fetch. The parent mode also mounts the actual SessionSettingsPanels and ServerSDKProvider; only their connection lookup is substituted. Startup Session DTOs use the current `location` shape. No real application/server is restarted, no real feedback is stored, and browser requests are restricted to static assets on 4343.

The memory feedback handler checks both location query values against the submitting session, modeling the current LocationMiddleware and Core Feedback directory validation. The old product emitted no location query and the parent workspace submission failed with the expected public rejection. The repair supplies directory/workspace from the parent's authoritative session read and disables submission while location is unknown.

Latest: `results/workspace-fixed-2026-10-28T14-23-48-966Z/report.json` contains 20 interaction cases and 6 production readiness checks, all passing. Seven interactions use the actual parent: current-session submission and late success/error across another session, a different server and a replacement SDK at the same URL. Direct component cases additionally cover all category/rating values, exact trimmed payload, busy duplicate prevention, public error/draft/retry, disabled controls and unmounts. Existing assertions were retained when adding the stricter location policy.

Reproduce with the installed Node Vite CLI: build this directory's vite.config.ts, start its preview on 127.0.0.1:4343 with strictPort, then run browser-acceptance.mjs with a phase label. Use the existing local Chrome; do not install a browser. Stop only that owned preview afterward. `summarize-current.cjs` verifies the retained reports and generates the scoped comparison.

This is production-component/browser evidence with memory business responses. It is not live Core/database, actual server-picker navigation, native desktop, installer or stress acceptance.
