import { createContext, createEffect, createSignal, onCleanup, useContext, type JSX, type ParentProps } from "solid-js"
import { ToastV2 } from "@arforge-ai/ui/v2/toast-v2"

const ComposerRegistration = createContext<(element: HTMLElement) => () => void>()
const composerGap = 12
const titlebarClearance = 56

export function useWorkspaceToastComposer() {
  const register = useContext(ComposerRegistration)
  return (element: HTMLElement) => {
    if (register) onCleanup(register(element))
  }
}

export function WorkspaceToasts(props: ParentProps) {
  const [composers, setComposers] = createSignal<readonly HTMLElement[]>([])
  const [region, setRegion] = createSignal<HTMLElement>()
  const [placement, setPlacement] = createSignal<{ bottom: number; maxHeight?: number }>()

  const register = (element: HTMLElement) => {
    setComposers((items) => [...items, element])
    return () => setComposers((items) => items.filter((item) => item !== element))
  }

  const style = (): JSX.CSSProperties | undefined => {
    const position = placement()
    if (!position) return
    const scrollable = position.maxHeight !== undefined
    return {
      bottom: `${position.bottom}px`,
      "max-height": scrollable ? `${position.maxHeight}px` : undefined,
      "overflow-y": scrollable ? "auto" : undefined,
      "pointer-events": scrollable ? "auto" : undefined,
    }
  }

  createEffect(() => {
    const root = region()
    const surfaces = composers()
    const list = root?.querySelector<HTMLElement>('[data-slot="toast-v2-list"]')
    if (!root || !list || !surfaces.length) {
      setPlacement(undefined)
      return
    }

    let frame: number | undefined
    const measure = () => {
      frame = undefined
      const height = list.scrollHeight
      if (!height) {
        setPlacement(undefined)
        return
      }

      // Compare against the resting position, even while the list is lifted.
      // Measuring only the lifted box would send it back into the composer.
      const viewport = window.innerHeight
      const restingInset = Number.parseFloat(getComputedStyle(root).getPropertyValue("--toast-v2-resting-bottom"))
      if (!Number.isFinite(restingInset)) return
      const restingBottom = viewport - restingInset
      const horizontal = root.getBoundingClientRect()
      let top = restingBottom
      for (const surface of surfaces) {
        const box = surface.getBoundingClientRect()
        if (!box.width || !box.height || box.right <= horizontal.left || box.left >= horizontal.right) continue
        if (box.bottom <= restingBottom - height || box.top >= restingBottom) continue
        top = Math.min(top, box.top - composerGap)
      }

      if (top === restingBottom) {
        setPlacement(undefined)
        return
      }
      const bottom = Math.ceil(viewport - top)
      const available = Math.max(0, viewport - bottom - titlebarClearance)
      setPlacement({ bottom, maxHeight: height > available ? available : undefined })
    }

    const schedule = () => {
      if (frame === undefined) frame = requestAnimationFrame(measure)
    }
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule)
    const observed = new Set<HTMLElement>([root])
    for (const surface of surfaces) {
      // Resizing the surrounding workspace can move a max-width composer
      // even when the composer itself does not change size.
      for (let node: HTMLElement | null = surface; node && node !== document.body; node = node.parentElement)
        observed.add(node)
    }
    for (const element of observed) resize?.observe(element)
    window.addEventListener("resize", schedule)
    window.addEventListener("scroll", schedule, true)
    schedule()
    onCleanup(() => {
      resize?.disconnect()
      window.removeEventListener("resize", schedule)
      window.removeEventListener("scroll", schedule, true)
      if (frame !== undefined) cancelAnimationFrame(frame)
    })
  })

  return (
    <ComposerRegistration.Provider value={register}>
      {props.children}
      <ToastV2.Region ref={setRegion} style={style()} />
    </ComposerRegistration.Provider>
  )
}
