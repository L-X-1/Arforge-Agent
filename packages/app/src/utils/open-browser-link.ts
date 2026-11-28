import type { Platform } from "@/context/platform"

export function isBrowserLinkUrl(url: string) {
  try {
    const parsed = new URL(url)
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password
  } catch {
    return false
  }
}

export async function openBrowserLink(platform: Pick<Platform, "openLink" | "tryOpenLink">, url: string) {
  if (!isBrowserLinkUrl(url)) return false
  try {
    if (platform.tryOpenLink) return await platform.tryOpenLink(url)
    platform.openLink(url)
    return true
  } catch {
    return false
  }
}
