import { normalizeWorkbenchBrowserUrl, type BrowserPageCommand, type BrowserPageState } from "@/browser-workbench"

export function canRunBrowserCommand(busy: boolean, action: BrowserPageCommand) {
  return !busy || action.action === "stop"
}

// A retry is read from a Solid store proxy. Electron IPC accepts structured
// clone data, so capture the command's primitive fields before crossing it.
export function browserCommandPayload(command: BrowserPageCommand): BrowserPageCommand {
  return command.action === "navigate"
    ? { action: "navigate", url: normalizeWorkbenchBrowserUrl(command.url) }
    : { action: command.action }
}

export function browserRetryCommand(
  page: Pick<BrowserPageState, "url" | "retryUrl">,
  lastCommand: BrowserPageCommand | undefined,
  commandFailed: boolean,
): BrowserPageCommand {
  if (commandFailed || !page.retryUrl) return lastCommand ?? { action: "reload" }
  // Reload an already recorded failed entry so Retry does not duplicate it in history.
  return page.retryUrl === page.url ? { action: "reload" } : { action: "navigate", url: page.retryUrl }
}
