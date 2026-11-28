import { For, Show, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@arforge-ai/ui/button"
import type { FrontendDiagnosis } from "@arforge-ai/schema/frontend-diagnosis"
import type { MultimodalDiagnosis } from "@arforge-ai/schema/multimodal-diagnosis"
import type { Locale } from "@/context/language"
import { copyTextUsingSelection } from "@/utils/copy-text-selection"
import { diagnosisPositionCopy, diagnosisSourceFrame, diagnosisSourceLabel, type DiagnosisSourceKind } from "./diagnostics-presentation"

export function DiagnosticSourceFrame(props: {
  source: MultimodalDiagnosis.Source
  syntax: FrontendDiagnosis.SyntaxCheck
  kind: DiagnosisSourceKind
  locale: Locale
}) {
  const frame = () => diagnosisSourceFrame(props.source, props.syntax, props.kind)
  const [state, setState] = createStore({ copying: false, result: undefined as "copied" | "error" | undefined })
  let container: HTMLDetailsElement | undefined
  let disposed = false
  onCleanup(() => { disposed = true })
  const copyLocation = async (location: string) => {
    if (state.copying) return
    setState({ copying: true, result: undefined })
    let copied = copyTextUsingSelection(location, container)
    if (!copied) {
      try {
        const clipboard = navigator.clipboard
        if (clipboard?.writeText) {
          await clipboard.writeText(location)
          copied = true
        }
      } catch {
        // Keep the location selectable when Clipboard API permission is denied.
      }
    }
    if (!disposed) setState({ copying: false, result: copied ? "copied" : "error" })
  }
  return (
    <Show when={frame()} keyed>
      {(value) => {
        const labels = () => diagnosisPositionCopy(value.line, value.column, props.locale)
        return (
          <details ref={container} class="arforge-management-raw-details" data-testid="diagnostics-source-frame">
            <summary>{labels().show}</summary>
            <div class="flex min-w-0 flex-col gap-2 pt-2">
              <p class="text-11-regular text-text-weak">
                {diagnosisSourceLabel(props.source.type, props.locale)} · {labels().snapshot}
              </p>
              <div class="min-w-0 rounded-md bg-background-stronger p-2">
                <For each={value.lines}>
                  {(line) => (
                    <div class="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-2" data-diagnostic-line={line.number}>
                      <span class="min-w-7 text-end text-11-regular text-text-weak tabular-nums">{line.number}</span>
                      <code dir="ltr" class="whitespace-pre-wrap text-12-regular text-text-strong [overflow-wrap:anywhere] [tab-size:4]">
                        {line.before}
                        <Show when={line.mark !== undefined}>
                          <mark class="rounded-sm border-b-2 border-current bg-v2-state-bg-warning text-text-strong" data-source-column={value.column}>
                            {line.mark || "▏"}
                          </mark>
                        </Show>
                        {line.after}
                      </code>
                    </div>
                  )}
                </For>
              </div>
              <Show when={value.location}>
                {(location) => (
                  <>
                    <code dir="ltr" class="select-text text-11-regular" data-testid="diagnostics-file-location">{location()}</code>
                    <div class="flex flex-wrap items-center gap-2">
                      <Button size="small" variant="secondary" disabled={state.copying} onClick={() => void copyLocation(location())}>
                        {labels().copy}
                      </Button>
                      <span role="status" class="text-11-regular text-text-weak">
                        {state.result ? labels()[state.result] : ""}
                      </span>
                    </div>
                  </>
                )}
              </Show>
            </div>
          </details>
        )
      }}
    </Show>
  )
}
