#!/usr/bin/env bun

import { Script } from "@arforge-ai/script"
import path from "path"
import { fileURLToPath } from "url"
import { buildPluginSDK } from "./plugin-sdk"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const dir = path.resolve(__dirname, "..")

process.chdir(dir)

const generated = await import("./generate.ts")
const outdir = process.env.ARFORGE_NODE_OUT || "./dist/node"

const result = await Bun.build({
  target: "node",
  entrypoints: ["./src/node.ts"],
  outdir,
  format: "esm",
  sourcemap: "linked",
  external: ["jsonc-parser", "@lydell/node-pty"],
  define: {
    ARFORGE_MODELS_DEV: generated.modelsData,
    ARFORGE_VERSION: JSON.stringify(Script.version),
    ARFORGE_CHANNEL: `'${Script.channel}'`,
  },
  files: {
    "arforge-web-ui.gen.ts": "",
  },
})
if (!result.success) throw new AggregateError(result.logs, "Node backend build failed")
await buildPluginSDK(path.resolve(outdir, "plugin-sdk"), Script.version)

if (process.platform === "win32") {
  const helper = await Bun.build({
    entrypoints: ["./src/sandbox/windows-sidecar-helper.ts"],
    minify: true,
    compile: {
      autoloadBunfig: false,
      autoloadDotenv: false,
      autoloadTsconfig: false,
      autoloadPackageJson: false,
      outfile: path.resolve(outdir, "arforge-sandbox.exe"),
    },
  })
  if (!helper.success) throw new AggregateError(helper.logs, "Windows sandbox helper build failed")
}

console.log("Build complete")
