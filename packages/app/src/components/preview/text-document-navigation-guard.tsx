import { useBeforeLeave, useLocation } from "@solidjs/router"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { textDocumentCloseGuard } from "./text-document-close-guard"

export function useTextDocumentNavigationGuard() {
  const location = useLocation()
  const language = useLanguage()
  const persistenceScope = usePlatform().persistenceScope
  useBeforeLeave((event) => {
    if (event.defaultPrevented) return
    if (typeof event.to === "string") {
      const target = new URL(event.to, window.location.href)
      // In-page anchors and identical routes do not leave the editing context.
      if (target.pathname === location.pathname && target.search === location.search) return
    }
    if (!textDocumentCloseGuard.confirm({ persistenceScope }, language.locale().startsWith("zh"), true)) {
      event.preventDefault()
    }
  })
}
