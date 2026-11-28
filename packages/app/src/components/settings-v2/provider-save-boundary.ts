import { createContext } from "solid-js"

/** Registers a provider save that includes a separate credential write. */
export const SettingsProviderSaveContext = createContext<() => () => void>()
