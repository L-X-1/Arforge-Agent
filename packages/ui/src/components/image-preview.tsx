import { Dialog as Kobalte } from "@kobalte/core/dialog"
import { useI18n } from "../context/i18n"
import { IconButton } from "./icon-button"

export interface ImagePreviewProps {
  src: string
  alt?: string
}

export function ImagePreview(props: ImagePreviewProps) {
  const i18n = useI18n()
  let previousFocus: HTMLElement | undefined

  return (
    <div data-component="image-preview">
      <div data-slot="image-preview-container">
        <Kobalte.Content
          data-slot="image-preview-content"
          aria-label={props.alt?.trim() || i18n.t("ui.imagePreview.alt")}
          onOpenAutoFocus={(event) => {
            const content = event.currentTarget
            if (!(content instanceof HTMLElement)) return
            const { activeElement, body } = content.ownerDocument
            previousFocus = activeElement instanceof HTMLElement && activeElement !== body ? activeElement : undefined
          }}
          onCloseAutoFocus={(event) => {
            // A programmatically opened preview has no Kobalte trigger to receive focus.
            const content = event.currentTarget
            if (event.defaultPrevented || !(content instanceof HTMLElement) || !previousFocus?.isConnected) return

            const { activeElement, body } = content.ownerDocument
            if (activeElement && activeElement !== body && !content.contains(activeElement)) return
            if (
              previousFocus.ownerDocument !== content.ownerDocument ||
              previousFocus.closest('[hidden], [inert], [aria-hidden="true"]')
            )
              return

            previousFocus.focus({ preventScroll: true })
          }}
        >
          <div data-slot="image-preview-header">
            <Kobalte.CloseButton
              data-slot="image-preview-close"
              as={IconButton}
              icon="close"
              variant="ghost"
              aria-label={i18n.t("ui.common.close")}
            />
          </div>
          <div data-slot="image-preview-body">
            <img src={props.src} alt={props.alt ?? i18n.t("ui.imagePreview.alt")} data-slot="image-preview-image" />
          </div>
        </Kobalte.Content>
      </div>
    </div>
  )
}
