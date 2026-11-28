import { execFile } from "child_process"
import { Effect } from "effect"
import fs from "fs/promises"
import path from "path"
import { promisify } from "util"
import { pathToFileURL } from "url"
import { Repository } from "@arforge-ai/core/repository"
import { tmpdir } from "./tmpdir"

const exec = promisify(execFile)

export function withGitRemote<A, E, R>(
  use: (fixture: Awaited<ReturnType<typeof gitRemote>>) => Effect.Effect<A, E, R>,
) {
  return Effect.acquireUseRelease(
    Effect.promise(tmpdir),
    // Register disposal before Git starts, and let initialization close its child
    // processes before removing the directory if the caller is interrupted.
    ({ path }) => Effect.promise(() => gitRemote(path)).pipe(Effect.uninterruptible, Effect.flatMap(use)),
    (root) => Effect.promise(() => root[Symbol.asyncDispose]()),
  )
}

async function gitRemote(root: string) {
  const origin = path.join(root, "origin.git")
  const source = path.join(root, "source")
  await git(root, "init", "--bare", "--initial-branch=main", "--template=", origin)
  await git(root, "init", "--initial-branch=main", "--template=", source)
  await fs.writeFile(path.join(source, "README.md"), "one\n")
  await git(source, "add", "README.md")
  await commitReadme(source, "initial")
  await git(source, "remote", "add", "origin", pathToFileURL(origin).href)
  await git(source, "push", "-u", "origin", "main")
  return {
    root,
    source,
    remote: pathToFileURL(origin).href,
    reference: { ...Repository.parseRemote("owner/repo"), remote: pathToFileURL(origin).href },
  }
}

export async function commit(source: string, content: string, message: string) {
  await fs.writeFile(path.join(source, "README.md"), content)
  await commitReadme(source, message)
  await git(source, "push")
}

export async function branch(source: string, name: string, content: string) {
  await git(source, "checkout", "-b", name)
  await fs.writeFile(path.join(source, "README.md"), content)
  await commitReadme(source, name)
  await git(source, "push", "-u", "origin", name)
}

function commitReadme(source: string, message: string) {
  return git(
    source,
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=Test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    message,
    "--",
    "README.md",
  )
}

export async function git(cwd: string, ...args: string[]) {
  await exec("git", args, { cwd })
}
