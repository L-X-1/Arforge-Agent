import assert from "node:assert/strict"
import { NodeHttpServer } from "@effect/platform-node"
import { Context, Effect, Layer } from "effect"
import { HttpRouter, HttpServer } from "effect/unstable/http"
import { HttpApi, HttpApiBuilder } from "effect/unstable/httpapi"
import { connect, type Socket as NetSocket } from "node:net"
import { createServer } from "node:http"
import { writeFile } from "node:fs/promises"
import { Pty } from "@arforge-ai/core/pty"
import { PtyTicket } from "@arforge-ai/core/pty/ticket"
import { Location } from "@arforge-ai/core/location"
import { AbsolutePath } from "@arforge-ai/core/schema"
import { Project } from "@arforge-ai/core/project"
import { Authorization } from "@arforge-ai/server/middleware/authorization"
import { Api } from "@arforge-ai/server/api"
import { LocationMiddleware, type LocationServices } from "@arforge-ai/server/location"
import { PtyEnvironment } from "@arforge-ai/server/pty-environment"
import { schemaErrorLayer } from "@arforge-ai/server/middleware/schema-error"
import { PtyHandler } from "@arforge-ai/server/handlers/pty"

// Real handler + real Node upgrade adapter + TCP frames. Only the process side
// is deterministic: HTTP DELETE invokes the same attachment onEnd contract as
// core removal, without a shell, database, credentials or user configuration.
async function runPtyCloseWire() {
  const abortDuringClose = process.argv[2] === "abort"
  const id = Pty.Info.fields.id.make("pty_wire_close")
  const directory = AbsolutePath.make(process.cwd())
  const info: Pty.Info = { id, title: "wire-close", command: "fixture", args: [], cwd: directory, status: "running", pid: 1 }
  let removed = false, detachCount = 0, attachment: Pty.AttachInput | undefined
  let detached!: () => void
  const detachment = new Promise<void>(resolve => { detached = resolve })
  const get = () => removed ? Effect.fail(new Pty.NotFoundError({ ptyID: id })) : Effect.succeed(info)
  const ptyService = Pty.Service.of({
    get,
    list: () => Effect.succeed(removed ? [] : [info]),
    create: () => Effect.die("No process creation in close-wire regression"),
    update: () => get(),
    write: () => Effect.void,
    remove: () => Effect.sync(() => { removed = true; attachment?.onEnd({}) }),
    attach: (_id, input) => Effect.sync(() => {
      attachment = input
      return { replay: "wire-ready", cursor: 10, write: () => {}, activate: () => {}, detach: () => { detachCount++; detached() } }
    }),
  })
  const locationService = Location.Service.of({ directory, project: { id: Project.ID.global, directory } })
  // The wire fixture replaces the location service graph, not the HTTP/WS
  // transport. Unused location services are deliberately absent and fail if a
  // new handler starts depending on them; no database/plugin graph is started.
  const locationContext = Context.makeUnsafe<LocationServices>(new Map<string, unknown>([
    [Pty.Service.key, ptyService], [Location.Service.key, locationService],
  ]))
  const services = Layer.mergeAll(
    Layer.succeed(Pty.Service, ptyService),
    Layer.effect(PtyTicket.Service, PtyTicket.make()),
    PtyEnvironment.layer,
    Layer.succeed(Location.Service, locationService),
    Layer.succeed(LocationMiddleware, LocationMiddleware.of(effect => Effect.provideContext(effect, locationContext))),
    Layer.succeed(Authorization, Authorization.of(effect => effect)),
    schemaErrorLayer,
  )
  type PtyGroup = Extract<(typeof Api.groups)[string], { readonly identifier: "server.pty" }>
  const group = Object.values(Api.groups).find((candidate): candidate is PtyGroup => candidate.identifier === "server.pty")
  assert.ok(group)
  const api = HttpApi.make(Api.identifier).add(group)
  const routes = HttpApiBuilder.layer(api).pipe(Layer.provide(PtyHandler), Layer.provide(services))
  const nodeServer = createServer(), serverSockets = new Set<NetSocket>()
  nodeServer.on("connection", socket => { serverSockets.add(socket); socket.once("close", () => serverSockets.delete(socket)) })
  const server = HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
    Layer.provideMerge(NodeHttpServer.layer(() => nodeServer, { host: "127.0.0.1", port: 0, gracefulShutdownTimeout: "1 second" })),
  )
  const receipt = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const context = yield* Layer.build(server)
    const address = Context.get(context, HttpServer.HttpServer).address
    if (address._tag !== "TcpAddress") throw new Error("TCP test listener required")
    return yield* Effect.promise(async () => {
      const socket = connect({ host: "127.0.0.1", port: address.port })
      let bytes = Buffer.alloc(0), headerEnd = -1, parsed = 0, acknowledged = false
      const frames: { opcode: number; payloadHex: string; closeCode?: number }[] = []
      const protocolErrors: string[] = []
      let ready!: () => void, finish!: () => void
      const opened = new Promise<void>(resolve => { ready = resolve })
      const ended = new Promise<void>(resolve => { finish = resolve })
      const timer = setTimeout(() => socket.destroy(new Error("close-wire deadline")), 5000)
      socket.on("connect", () => socket.write([
        `GET /api/pty/${id}/connect?location[directory]=${encodeURIComponent(directory)} HTTP/1.1`,
        `Host: 127.0.0.1:${address.port}`, "Connection: Upgrade", "Upgrade: websocket",
        "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "", "",
      ].join("\r\n")))
      socket.on("error", error => { protocolErrors.push(error.message); ready(); finish() })
      socket.on("close", finish)
      socket.on("data", chunk => {
        bytes = Buffer.concat([bytes, chunk])
        if (headerEnd < 0) {
          const end = bytes.indexOf("\r\n\r\n"); if (end < 0) return
          headerEnd = end + 4; parsed = headerEnd
        }
        while (parsed + 2 <= bytes.length) {
          const first = bytes[parsed], second = bytes[parsed + 1], size = second & 0x7f
          if ((first & 0x70) !== 0 || (second & 0x80) !== 0 || size > 125) {
            protocolErrors.push("invalid server frame at byte " + (parsed - headerEnd)); break
          }
          if (parsed + 2 + size > bytes.length) break
          const opcode = first & 0x0f, payload = bytes.subarray(parsed + 2, parsed + 2 + size)
          frames.push({ opcode, payloadHex: payload.toString("hex"), ...(opcode === 8 && size >= 2 ? { closeCode: payload.readUInt16BE() } : {}) })
          parsed += 2 + size
          if (opcode === 1 || opcode === 2) ready()
          if (opcode === 8 && !acknowledged) {
            if (abortDuringClose) { socket.destroy(); break }
            acknowledged = true
            const mask = Buffer.from([1, 2, 3, 4]), masked = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]))
            socket.write(Buffer.concat([Buffer.from([0x88, 0x80 | size]), mask, masked]))
          }
        }
      })
      try {
        await opened
        const deleted = await fetch(`http://127.0.0.1:${address.port}/api/pty/${id}?location[directory]=${encodeURIComponent(directory)}`, { method: "DELETE", signal: AbortSignal.timeout(5000) })
        await ended
        await new Promise<void>((resolve, reject) => {
          const deadline = setTimeout(() => reject(new Error("PTY attachment was not detached after close")), 2000)
          void detachment.then(() => { clearTimeout(deadline); resolve() }, reject)
        })
        const result = { mode: abortDuringClose ? "abort-during-close" : "peer-ack", deleteStatus: deleted.status, handshake: bytes.subarray(0, headerEnd).toString(), frames, protocolErrors,
          afterUpgradeHex: bytes.subarray(headerEnd).toString("hex"), httpAfterUpgrade: bytes.subarray(headerEnd).includes(Buffer.from("HTTP/1.1")),
          acknowledged, detachCount, clientSocketDestroyed: socket.destroyed, trailingHex: bytes.subarray(parsed).toString("hex") }
        if (process.env.ARFORGE_PTY_WIRE_RECEIPT) await writeFile(process.env.ARFORGE_PTY_WIRE_RECEIPT, JSON.stringify(result, null, 2) + "\n")
        return result
      } finally { clearTimeout(timer); socket.destroy() }
    })
  })))
  await new Promise<void>(resolve => setImmediate(resolve))
  const completed = { ...receipt, scopeClosed: true, serverListening: nodeServer.listening, ownedServerSockets: [...serverSockets].filter(socket => !socket.destroyed).length }
  if (process.env.ARFORGE_PTY_WIRE_RECEIPT) await writeFile(process.env.ARFORGE_PTY_WIRE_RECEIPT, JSON.stringify(completed, null, 2) + "\n")
  assert.ok(receipt.handshake.startsWith("HTTP/1.1 101"))
  assert.equal(receipt.deleteStatus, 204)
  assert.equal(receipt.httpAfterUpgrade, false, "An upgraded socket must not receive an HTTP response after its close frame")
  assert.deepEqual(receipt.protocolErrors, [])
  assert.equal(receipt.frames.at(-1)?.opcode, 8)
  assert.equal(receipt.frames.at(-1)?.closeCode, 1000)
  assert.equal(receipt.trailingHex, "")
  assert.equal(receipt.acknowledged, !abortDuringClose)
  assert.equal(receipt.detachCount, 1)
  assert.equal(completed.scopeClosed, true)
  assert.equal(completed.serverListening, false)
  assert.equal(completed.ownedServerSockets, 0)
  assert.equal(receipt.clientSocketDestroyed, true)
  return completed
}

await runPtyCloseWire()
