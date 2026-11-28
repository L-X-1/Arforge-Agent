import { Show } from "solid-js"
import { useLanguage } from "@/context/language"

export function hostShellDirectory(request: {
  action: string
  requiresHumanConfirmation?: boolean
  metadata?: Readonly<Record<string, unknown>>
}): string | undefined {
  if (request.action !== "bash" || request.requiresHumanConfirmation !== true) return
  const execution = request.metadata?.shellExecution
  if (!execution || typeof execution !== "object" || Array.isArray(execution)) return
  const { authority, cwd } = execution as Record<string, unknown>
  if (authority === "host-account" && typeof cwd === "string" && cwd.length > 0) return cwd
}

export function HostShellApproval(props: { directory: string | undefined }) {
  const language = useLanguage()
  return (
    <Show when={props.directory}>
      {(directory) => (
        <div class="flex min-w-0 flex-col gap-2 text-12-regular" data-testid="host-shell-approval">
          <p class="text-text-base">{language.t("ui.permission.hostShell.authority")}</p>
          <dl class="min-w-0">
            <dt class="text-text-muted">{language.t("ui.permission.hostShell.directory")}</dt>
            <dd>
              <code dir="ltr" data-shell-cwd class="block min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere] text-text-base">
                {directory()}
              </code>
            </dd>
          </dl>
        </div>
      )}
    </Show>
  )
}
