import {
  WINDOWS_SANDBOX_CLEANUP_BRIDGE_FLAG,
  WINDOWS_SANDBOX_CLEANUP_FLAG,
  WINDOWS_SANDBOX_HELPER_FLAG,
  runWindowsSandboxCleanup,
  runWindowsSandboxCleanupBridge,
  runWindowsSandboxLauncher,
} from "./windows-launcher"
import { probeWindowsNativeCapability, WINDOWS_SANDBOX_PROBE_FLAG } from "./windows-native-capability"

const [mode, payload] = process.argv.slice(2)

if (process.platform !== "win32") throw new Error("Windows sandbox helper requires Windows")

switch (mode) {
  case WINDOWS_SANDBOX_PROBE_FLAG:
    console.log(JSON.stringify({ protocol: 1, capability: probeWindowsNativeCapability() }))
    break
  case WINDOWS_SANDBOX_HELPER_FLAG:
    process.exitCode = runWindowsSandboxLauncher(payload)
    break
  case WINDOWS_SANDBOX_CLEANUP_BRIDGE_FLAG:
    process.exitCode = await runWindowsSandboxCleanupBridge(payload)
    break
  case WINDOWS_SANDBOX_CLEANUP_FLAG:
    process.exitCode = runWindowsSandboxCleanup(payload)
    break
  default:
    throw new Error("Invalid Windows sandbox helper command")
}
