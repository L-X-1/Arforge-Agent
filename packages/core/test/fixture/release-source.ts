import { $ } from "bun"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

export async function createReleaseSource(fixture: string) {
  const root = join(fixture, "source")
  const dependency = join(root, "node_modules", "release-test-dependency")
  await mkdir(dependency, { recursive: true })
  await writeFile(join(root, ".gitignore"), "node_modules/\n")
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "release-test", version: "1.2.3" }))
  await writeFile(
    join(root, "bun.lock"),
    JSON.stringify({
      lockfileVersion: 1,
      packages: {
        "release-test-dependency": ["release-test-dependency@1.0.0", "", {}, "sha512-fixture"],
      },
    }),
  )
  await writeFile(join(dependency, "package.json"), JSON.stringify({ license: "MIT" }))

  await $`git init -q --template=`.cwd(root).quiet()
  await $`git -c core.fsmonitor=false add .gitignore package.json bun.lock`.cwd(root).quiet()
  await $`git -c core.fsmonitor=false -c user.name=Test -c user.email=test@arforge.test -c commit.gpgsign=false commit -qm fixture`
    .cwd(root)
    .quiet()
  return root
}
