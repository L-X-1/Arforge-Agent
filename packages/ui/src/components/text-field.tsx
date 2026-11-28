import { TextField as Kobalte } from "@kobalte/core/text-field"
import { createSignal, onCleanup, Show, splitProps } from "solid-js"
import type { ComponentProps } from "solid-js"
import { useI18n } from "../context/i18n"
import { IconButton } from "./icon-button"
import { Tooltip } from "./tooltip"
import { useUIPresentation, type UIPresentation } from "../context/presentation"
import { copyTextUsingSelection } from "../clipboard"

export interface TextFieldProps
  extends ComponentProps<typeof Kobalte.Input>,
    Partial<
      Pick<
        ComponentProps<typeof Kobalte>,
        | "name"
        | "defaultValue"
        | "value"
        | "onChange"
        | "onKeyDown"
        | "validationState"
        | "required"
        | "disabled"
        | "readOnly"
      >
    > {
  label?: string
  hideLabel?: boolean
  description?: string
  error?: string
  variant?: "normal" | "ghost"
  copyable?: boolean
  copyKind?: "clipboard" | "link"
  multiline?: boolean
  presentation?: UIPresentation
}

export function TextField(props: TextFieldProps) {
  const i18n = useI18n()
  const presentation = useUIPresentation(() => props.presentation)
  const [local, others] = splitProps(props, [
    "name",
    "defaultValue",
    "value",
    "onChange",
    "onKeyDown",
    "validationState",
    "required",
    "disabled",
    "readOnly",
    "class",
    "label",
    "hideLabel",
    "description",
    "error",
    "variant",
    "copyable",
    "copyKind",
    "multiline",
    "presentation",
  ])
  const [copyState, setCopyState] = createSignal<"idle" | "pending" | "copied" | "failed">("idle")
  let field: HTMLDivElement | undefined
  let active = true
  let resetCopy: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => {
    active = false
    clearTimeout(resetCopy)
  })

  const feedback = () => {
    if (copyState() === "copied") return i18n.t("ui.textField.copied")
    if (copyState() === "failed") return i18n.t("ui.message.copyUnavailable")
    return undefined
  }
  const label = () => {
    const result = feedback()
    if (result) return result
    if (local.copyKind === "link") return i18n.t("ui.textField.copyLink")
    return i18n.t("ui.textField.copyToClipboard")
  }

  const icon = () => {
    if (copyState() === "copied") return "check"
    if (local.copyKind === "link") return "link"
    return "copy"
  }

  async function handleCopy() {
    if (!local.copyable || copyState() === "pending" || !field) return
    const origin = field
    const input = origin.querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-slot="input-input"]')
    const value = input?.value ?? local.value ?? local.defaultValue ?? ""
    clearTimeout(resetCopy)
    setCopyState("pending")
    let copied = false
    try {
      const clipboard = navigator.clipboard
      if (clipboard?.writeText) {
        await clipboard.writeText(value)
        copied = true
      }
    } catch {
      // Browser clipboard support does not guarantee that a write is allowed.
    }
    if (!active || !origin.isConnected) return
    if (!local.copyable || (input && (!input.isConnected || input.value !== value))) {
      setCopyState("idle")
      return
    }
    if (!copied) copied = copyTextUsingSelection(value, origin)
    setCopyState(copied ? "copied" : "failed")
    resetCopy = setTimeout(() => setCopyState("idle"), 2000)
  }

  return (
    <Kobalte
      ref={field}
      data-component="input"
      data-presentation={presentation()}
      data-variant={local.variant || "normal"}
      name={local.name}
      defaultValue={local.defaultValue}
      value={local.value}
      onChange={local.onChange}
      onKeyDown={local.onKeyDown}
      onClick={() => void handleCopy()}
      required={local.required}
      disabled={local.disabled}
      readOnly={local.readOnly}
      validationState={local.validationState}
    >
      <Show when={local.label}>
        <Kobalte.Label data-slot="input-label" classList={{ "sr-only": local.hideLabel }}>
          {local.label}
        </Kobalte.Label>
      </Show>
      <div data-slot="input-wrapper">
        <Show
          when={local.multiline}
          fallback={<Kobalte.Input {...others} data-slot="input-input" class={local.class} />}
        >
          <Kobalte.TextArea {...others} autoResize data-slot="input-input" class={local.class} />
        </Show>
        <Show when={local.copyable}>
          <Tooltip value={label()} placement="top" gutter={4} forceOpen={!!feedback()} skipDelayDuration={0}>
            <IconButton
              type="button"
              icon={icon()}
              variant="ghost"
              data-slot="input-copy-button"
              aria-label={label()}
              aria-disabled={copyState() === "pending" || undefined}
            />
          </Tooltip>
          <span class="sr-only" role="status">{feedback()}</span>
        </Show>
      </div>
      <Show when={local.description}>
        <Kobalte.Description data-slot="input-description">{local.description}</Kobalte.Description>
      </Show>
      <Kobalte.ErrorMessage data-slot="input-error">{local.error}</Kobalte.ErrorMessage>
    </Kobalte>
  )
}
