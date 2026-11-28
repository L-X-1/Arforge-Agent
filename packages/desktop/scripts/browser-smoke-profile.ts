import { lstatSync, readdirSync } from "node:fs"
import { isAbsolute } from "node:path"

export function browserSmokeProfile() {
  const profile = process.env.ARFORGE_BROWSER_SMOKE_PROFILE
  if (!profile || !isAbsolute(profile) || !lstatSync(profile, { throwIfNoEntry: false })?.isDirectory() || readdirSync(profile).length) {
    throw new Error("Run this harness with bun packages/desktop/scripts/run-browser-smoke.ts so its profile is cleaned after Electron exits.")
  }
  return profile
}
