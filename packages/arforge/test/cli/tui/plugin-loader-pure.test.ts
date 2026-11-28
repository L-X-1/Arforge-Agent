import { expect, spyOn, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { pathToFileURL } from "url"
import { Flag } from "@arforge-ai/core/flag/flag"
import { tmpdir } from "../../fixture/fixture"
import { createTuiPluginApi } from "../../fixture/tui-plugin"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import { TuiConfig } from "../../../src/config/tui"

const { TuiPluginRuntime } = await import("../../../src/plugin/tui/runtime")

test("skips external tui plugins in pure mode", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      const file = path.join(dir, "plugin.ts")
      const spec = pathToFileURL(file).href
      const marker = path.join(dir, "called.txt")
      const meta = path.join(dir, "plugin-meta.json")

      await Bun.write(
        file,
        `export default {
  id: "demo.pure",
  tui: async (_api, options) => {
    if (!options?.marker) return
    await Bun.write(options.marker, "called")
  },
}
`,
      )

      return { spec, marker, meta }
    },
  })

  const pure = Object.getOwnPropertyDescriptor(Flag, "ARFORGE_PURE")!
  const meta = process.env.ARFORGE_PLUGIN_META_FILE

  const config = createTuiResolvedConfig({
    plugin: [[tmp.extra.spec, { marker: tmp.extra.marker }]],
    plugin_origins: [
      {
        spec: [tmp.extra.spec, { marker: tmp.extra.marker }],
        scope: "local",
        source: path.join(tmp.path, "tui.json"),
      },
    ],
  })
  const wait = spyOn(TuiConfig, "waitForDependencies").mockResolvedValue()
  const cwd = spyOn(process, "cwd").mockImplementation(() => tmp.path)

  try {
    // TUI discovery reads this flag directly. Keep the override out of the
    // environment captured by Effect's process-wide default ConfigProvider.
    Object.defineProperty(Flag, "ARFORGE_PURE", { ...pure, get: () => true })
    process.env.ARFORGE_PLUGIN_META_FILE = tmp.extra.meta
    await TuiPluginRuntime.init({ api: createTuiPluginApi(), config })
    await expect(fs.readFile(tmp.extra.marker, "utf8")).rejects.toThrow()
  } finally {
    try {
      await TuiPluginRuntime.dispose()
    } finally {
      cwd.mockRestore()
      wait.mockRestore()
      Object.defineProperty(Flag, "ARFORGE_PURE", pure)
      if (meta === undefined) delete process.env.ARFORGE_PLUGIN_META_FILE
      else process.env.ARFORGE_PLUGIN_META_FILE = meta
    }
  }
})
