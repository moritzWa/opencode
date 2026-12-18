import { CliRenderEvents, RendererControlState, type CliRenderer } from "@opentui/core"

type TitleRenderer = Pick<CliRenderer, "isDestroyed" | "controlState" | "setTerminalTitle">

// OpenTUI rejects terminal control from suspend() until resume() completes, e.g. while $EDITOR runs.
export function setTerminalTitle(renderer: TitleRenderer, title: string) {
  if (renderer.isDestroyed || renderer.controlState === RendererControlState.EXPLICIT_SUSPENDED) return
  renderer.setTerminalTitle(title.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " "))
}

export function destroyRenderer(renderer: TitleRenderer & Pick<CliRenderer, "destroy">) {
  if (renderer.isDestroyed) return
  setTerminalTitle(renderer, "")
  renderer.destroy()
}

type HealRenderer = Pick<CliRenderer, "isDestroyed" | "controlState" | "requestRender" | "on" | "off">

// The renderer only writes cells that differ from the frame it believes is on screen. When the terminal and that belief
// disagree (a dropped or misapplied frame), stale cells stay until something else rewrites them. A full repaint
// overwrites every cell inside one synchronized update, so it heals without flicker.
export function healTerminal(renderer: HealRenderer, options: { quiet?: number; max?: number } = {}) {
  const quiet = options.quiet ?? 1000
  const max = options.max ?? 5000
  let quietTimer: ReturnType<typeof setTimeout> | undefined
  let maxTimer: ReturnType<typeof setTimeout> | undefined
  let repainting = false

  const clear = () => {
    clearTimeout(quietTimer)
    clearTimeout(maxTimer)
    quietTimer = undefined
    maxTimer = undefined
  }
  const repaint = () => {
    clear()
    if (renderer.isDestroyed || renderer.controlState === RendererControlState.EXPLICIT_SUSPENDED) return
    // OpenTUI has no public full repaint; this is the flag its own resize and resume paths set.
    if (!("forceFullRepaintRequested" in renderer)) return
    renderer.forceFullRepaintRequested = true
    repainting = true
    renderer.requestRender()
  }
  const onFrame = () => {
    // The frame that carries the repaint must not schedule another one.
    if (repainting) {
      repainting = false
      return
    }
    clearTimeout(quietTimer)
    quietTimer = setTimeout(repaint, quiet)
    quietTimer.unref?.()
    if (maxTimer) return
    maxTimer = setTimeout(repaint, max)
    maxTimer.unref?.()
  }

  renderer.on(CliRenderEvents.FRAME, onFrame)
  return () => {
    renderer.off(CliRenderEvents.FRAME, onFrame)
    clear()
  }
}
