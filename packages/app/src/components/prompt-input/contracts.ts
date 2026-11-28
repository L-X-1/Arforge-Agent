import type { BoundModelSelection } from "./model-binding"
import type { Prompt, usePrompt } from "@/context/prompt"
import type { PromptInputHistory } from "./history-store"
import type { FollowupDraft } from "./submit"
import type { Accessor } from "solid-js"
import type { AgentMenuCatalogEntry } from "./agent-options"

export type PromptInputState = ReturnType<typeof usePrompt>

export type PromptInputSubmission = {
  abort: () => Promise<void> | void
  handleSubmit: (event: Event) => Promise<void> | void
}

export type PromptInputQueueDiscard = {
  sessionID: string
  expectedEditRevision?: string
  current: () => boolean
  remove: (expectedEditRevision: string) => Promise<void>
  clear: () => void
  refresh: () => void
}

export type PromptInputGoalControl = {
  enabled: Accessor<boolean>
  selected: Accessor<boolean>
  active: Accessor<boolean>
  canSelect: Accessor<boolean>
  label: Accessor<string>
  menuTitle: Accessor<string>
  menuDescription: Accessor<string>
  onToggle: () => void
  submit: (input: { sessionID: string; objective: string }) => Promise<boolean>
}

export type PromptInputControls = {
  agents: {
    available: AgentMenuCatalogEntry[]
    options: string[]
    current: string
    unavailable?: string
    loading: boolean
    visible: boolean
    select: (name: string | undefined) => void
  }
  model: {
    selection: BoundModelSelection
    paid: boolean
    loading: boolean
  }
  session: {
    id?: string
    canSubmit?: Accessor<boolean>
    tabs: {
      active: () => string | undefined
      all: () => string[]
      open: (tab: string) => void | Promise<void>
      setActive: (tab: string) => void
    }
    reviewPanel: {
      opened: () => boolean
      open: () => void
    }
  }
}

export interface PromptInputProps {
  class?: string
  state?: PromptInputState
  history?: PromptInputHistory
  submission?: PromptInputSubmission
  goal?: PromptInputGoalControl
  controls: PromptInputControls
  ref?: (el: HTMLDivElement) => void
  newSessionWorktree?: string
  onNewSessionWorktreeReset?: () => void
  edit?: { id: string; prompt: Prompt; context: FollowupDraft["context"] }
  onEditLoaded?: () => void
  shouldQueue?: () => boolean
  onQueue?: (draft: FollowupDraft) => void | Promise<void>
  captureQueue?: () => QueuedPromptWriter | undefined
  captureQueueDiscard?: () => PromptInputQueueDiscard | undefined
  onAbort?: () => void
  onSubmit?: () => void
}

export type QueuedPromptWriter = (draft: FollowupDraft, acceptDraft: () => void) => void | "deferred" | Promise<void | "deferred">
