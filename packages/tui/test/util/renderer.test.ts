import { expect, test } from "bun:test"
import { CliRenderEvents, RendererControlState } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { destroyRenderer, healTerminal, setTerminalTitle } from "../../src/util/renderer"

test("sets a title that contains control characters", async () => {
  await using setup = await createTestRenderer({ width: 10, height: 2 })
  await setup.renderer.setupTerminal()
  expect(() => setTerminalTitle(setup.renderer, "Fix parser bug\nin tokenizer")).not.toThrow()
})

test("clears the terminal title before destroying the renderer", () => {
  const calls: string[] = []
  destroyRenderer({
    isDestroyed: false,
    controlState: RendererControlState.IDLE,
    setTerminalTitle(title) {
      calls.push(`title:${title}`)
    },
    destroy() {
      calls.push("destroy")
    },
  })
  expect(calls).toEqual(["title:", "destroy"])
})

test("skips the title from suspend until resume completes and destroys a suspended renderer", async () => {
  await using setup = await createTestRenderer({ width: 10, height: 2 })
  await setup.renderer.setupTerminal()
  const suspending = setup.renderer.suspend()
  setTerminalTitle(setup.renderer, "suspending")
  await suspending
  const resuming = setup.renderer.resume()
  setTerminalTitle(setup.renderer, "resuming")
  await resuming
  await setup.renderer.suspend()
  destroyRenderer(setup.renderer)
  expect(setup.renderer.isDestroyed).toBe(true)
  expect(() => destroyRenderer(setup.renderer)).not.toThrow()
  await setup.renderer.closed
  expect(() => destroyRenderer(setup.renderer)).not.toThrow()
})

// OpenTUI clears the flag before it emits FRAME, so count the times it is raised.
function countRepaints(renderer: object) {
  if (!("forceFullRepaintRequested" in renderer)) throw new Error("renderer has no forceFullRepaintRequested")
  const state = { forced: 0, value: renderer.forceFullRepaintRequested === true }
  Object.defineProperty(renderer, "forceFullRepaintRequested", {
    get: () => state.value,
    set: (value: boolean) => {
      if (value) state.forced++
      state.value = value
    },
  })
  return state
}

test("repaints once after frames stop and does not repaint while idle", async () => {
  await using setup = await createTestRenderer({ width: 10, height: 2 })
  await setup.renderer.setupTerminal()
  expect("forceFullRepaintRequested" in setup.renderer).toBe(true)
  const repaints = countRepaints(setup.renderer)
  let frames = 0
  setup.renderer.on(CliRenderEvents.FRAME, () => frames++)
  const stop = healTerminal(setup.renderer, { quiet: 30, max: 1000 })
  setup.renderer.requestRender()
  await Bun.sleep(200)
  expect(repaints.forced).toBe(1)
  const settled = frames
  await Bun.sleep(200)
  expect(frames).toBe(settled)
  expect(repaints.forced).toBe(1)
  stop()
})

test("repaints during continuous frames once the maximum wait passes", async () => {
  await using setup = await createTestRenderer({ width: 10, height: 2 })
  await setup.renderer.setupTerminal()
  const repaints = countRepaints(setup.renderer)
  const stop = healTerminal(setup.renderer, { quiet: 1000, max: 80 })
  const until = Date.now() + 300
  while (Date.now() < until) {
    setup.renderer.requestRender()
    await Bun.sleep(10)
  }
  stop()
  expect(repaints.forced).toBeGreaterThanOrEqual(1)
})

test("stops repainting after dispose", async () => {
  await using setup = await createTestRenderer({ width: 10, height: 2 })
  await setup.renderer.setupTerminal()
  const repaints = countRepaints(setup.renderer)
  const stop = healTerminal(setup.renderer, { quiet: 30, max: 1000 })
  setup.renderer.requestRender()
  await Bun.sleep(5)
  stop()
  await Bun.sleep(150)
  expect(repaints.forced).toBe(0)
})
