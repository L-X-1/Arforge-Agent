import { onCleanup } from "solid-js"
import { toaster } from "@arforge-ai/ui/toast"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { openBrowserLink } from "@/utils/open-browser-link"
import { showToast } from "@/utils/toast"

export function createBrowserLinkFeedback() {
  const platform = usePlatform()
  const language = useLanguage()
  let attempt = 0
  let failureNotice: number | undefined

  const retire = () => {
    attempt++
    if (failureNotice !== undefined) toaster.dismiss(failureNotice)
    failureNotice = undefined
  }
  onCleanup(retire)

  const open = async (link: HTMLAnchorElement, href: string) => {
    retire()
    const current = attempt
    if (await openBrowserLink(platform, href)) return
    if (current !== attempt || !link.isConnected || !link.getClientRects().length) return
    failureNotice = showToast({
      variant: "error",
      title: language.t("toast.file.openLinkFailed.title"),
      description: language.t("toast.file.openLinkFailed.description"),
    })
  }

  return { open, retire }
}
