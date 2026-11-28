import { expect, test } from "bun:test"
import { type Virtualizer } from "@tanstack/solid-virtual"
import { mutationNodesContainElement, observeElementOffsetReconnectAware } from "./observe-element-offset"

test("matches only the scroll element or an ancestor containing it", () => {
  const route = document.createElement("section")
  const viewport = document.createElement("div")
  const child = document.createElement("div")
  const sibling = document.createElement("div")
  route.append(viewport)
  viewport.append(child)

  expect(mutationNodesContainElement([viewport], viewport)).toBe(true)
  expect(mutationNodesContainElement([route], viewport)).toBe(true)
  expect(mutationNodesContainElement([child, sibling], viewport)).toBe(false)
})

test("reports a divergent native offset once and ignores equal offsets and unrelated mutations", async () => {
  const route = document.createElement("section")
  const viewport = document.createElement("div")
  const unrelated = document.createElement("div")
  route.append(viewport)
  document.body.append(route)
  const instance = {
    scrollElement: viewport,
    targetWindow: window,
    scrollOffset: 79_400,
    options: {
      horizontal: false,
      isRtl: false,
      isScrollingResetDelay: 0,
      useScrollendEvent: false,
    },
  } as unknown as Virtualizer<HTMLDivElement, HTMLDivElement>
  const calls: [number, boolean][] = []
  let notify!: MutationCallback
  const observer = {
    observe() {},
    disconnect() {},
    takeRecords: () => [],
  } as unknown as MutationObserver
  const cleanup = observeElementOffsetReconnectAware(
    instance,
    (offset, isScrolling) => {
      calls.push([offset, isScrolling])
      instance.scrollOffset = offset
    },
    (callback) => {
      notify = callback
      return observer
    },
  )

  document.body.append(unrelated)
  unrelated.remove()
  notify(
    [mutationRecord(document.body, [], [unrelated]), mutationRecord(document.body, [unrelated], [])],
    observer,
  )
  await frames(2)
  expect(calls).toEqual([])

  route.remove()
  document.body.append(route)
  notify([mutationRecord(document.body, [], [route]), mutationRecord(document.body, [route], [])], observer)
  await frames(3)
  expect(calls).toEqual([[0, false]])

  route.remove()
  document.body.append(route)
  notify([mutationRecord(document.body, [], [route]), mutationRecord(document.body, [route], [])], observer)
  await frames(3)
  expect(calls).toEqual([[0, false]])

  cleanup?.()
  route.remove()
})

test("keeps checking until stale reset-delay callbacks can no longer win", () => {
  const route = document.createElement("section")
  const viewport = document.createElement("div")
  route.append(viewport)
  document.body.append(route)
  let now = 0
  let nextFrame = 0
  const pending = new Map<number, FrameRequestCallback>()
  const targetWindow = {
    performance: { now: () => now },
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      pending.set(++nextFrame, callback)
      return nextFrame
    },
    cancelAnimationFrame: (id: number) => { pending.delete(id) },
  }
  const advance = (time: number) => {
    now = time
    const callbacks = [...pending.values()]
    pending.clear()
    for (const callback of callbacks) callback(time)
  }
  const instance = {
    scrollElement: viewport,
    targetWindow,
    scrollOffset: 79_400,
    options: {
      horizontal: false,
      isRtl: false,
      isScrollingResetDelay: 20,
      useScrollendEvent: false,
    },
  } as unknown as Virtualizer<HTMLDivElement, HTMLDivElement>
  const calls: number[] = []
  let notify!: MutationCallback
  const observer = {
    observe() {},
    disconnect() {},
    takeRecords: () => [],
  } as unknown as MutationObserver
  const cleanup = observeElementOffsetReconnectAware(
    instance,
    (offset) => {
      calls.push(offset)
      instance.scrollOffset = offset
    },
    (callback) => {
      notify = callback
      return observer
    },
  )
  try {
    route.remove()
    document.body.append(route)
    notify([mutationRecord(document.body, [], [route]), mutationRecord(document.body, [route], [])], observer)
    advance(8)
    expect(instance.scrollOffset).toBe(0)

    advance(20)
    instance.scrollOffset = 79_400
    advance(36)

    expect(instance.scrollOffset).toBe(0)
    expect(calls).toEqual([0, 0])
    expect(pending.size).toBe(0)
  } finally {
    cleanup()
    route.remove()
  }
})

test.each([
  { name: "LTR", isRtl: false, expected: 240 },
  { name: "RTL", isRtl: true, expected: -240 },
])("reports the TanStack horizontal $name offset after reconnect", async ({ isRtl, expected }) => {
  const route = document.createElement("section")
  const viewport = document.createElement("div")
  route.append(viewport)
  document.body.append(route)
  viewport.scrollLeft = 240
  const instance = {
    scrollElement: viewport,
    targetWindow: window,
    scrollOffset: 0,
    options: {
      horizontal: true,
      isRtl,
      isScrollingResetDelay: 0,
      useScrollendEvent: false,
    },
  } as unknown as Virtualizer<HTMLDivElement, HTMLDivElement>
  const calls: [number, boolean][] = []
  const cleanup = observeElementOffsetReconnectAware(instance, (offset, isScrolling) => {
    calls.push([offset, isScrolling])
    instance.scrollOffset = offset
  })

  route.remove()
  document.body.append(route)
  await new Promise((resolve) => setTimeout(resolve, 0))
  await frames(3)

  expect(calls).toEqual([[expected, false]])
  cleanup?.()
  route.remove()
})

test("cleanup suppresses an already queued delegated offset callback", async () => {
  const viewport = document.createElement("div")
  document.body.append(viewport)
  viewport.scrollTop = 100
  const instance = {
    scrollElement: viewport,
    targetWindow: window,
    scrollOffset: 0,
    options: {
      horizontal: false,
      isRtl: false,
      isScrollingResetDelay: 10,
      useScrollendEvent: false,
    },
  } as unknown as Virtualizer<HTMLDivElement, HTMLDivElement>
  const calls: [number, boolean][] = []
  const cleanup = observeElementOffsetReconnectAware(instance, (offset, isScrolling) =>
    calls.push([offset, isScrolling]),
  )

  viewport.dispatchEvent(new Event("scroll"))
  cleanup?.()
  await new Promise((resolve) => setTimeout(resolve, 25))

  expect(calls).toEqual([[100, true]])
  viewport.remove()
})

test("cleanup cancels reconnect checks and delegated offset observation", async () => {
  const route = document.createElement("section")
  const viewport = document.createElement("div")
  route.append(viewport)
  document.body.append(route)
  const instance = {
    scrollElement: viewport,
    targetWindow: window,
    scrollOffset: 0,
    options: {
      horizontal: false,
      isRtl: false,
      isScrollingResetDelay: 50,
      useScrollendEvent: false,
    },
  } as unknown as Virtualizer<HTMLDivElement, HTMLDivElement>
  const calls: number[] = []
  const cleanup = observeElementOffsetReconnectAware(instance, (offset) => calls.push(offset))

  route.remove()
  document.body.append(route)
  await new Promise((resolve) => setTimeout(resolve, 0))
  cleanup?.()
  instance.scrollOffset = 100
  viewport.dispatchEvent(new Event("scroll"))
  await frames(4)

  expect(calls).toEqual([])
  route.remove()
})

async function frames(count: number) {
  for (let index = 0; index < count; index++) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  }
}

function mutationRecord(target: Node, addedNodes: Node[], removedNodes: Node[]) {
  return {
    target,
    addedNodes,
    removedNodes,
  } as unknown as MutationRecord
}
