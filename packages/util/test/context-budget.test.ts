import { expect, test } from "bun:test"
import { contextBudget, target } from "../src/context-budget.js"

const day = 86400
const now = day * 7
const quota = (codex: number, claude: number) => ({
  now,
  weeks: [
    { account: "codex:1", percent: codex, resets_at: now + 4 * day },
    { account: "Claude Code-credentials:2", percent: claude, resets_at: now + 4 * day },
  ],
})

test("either a strained provider or a strained pool tightens Auto", () => {
  const auto = (codex: number, claude: number) => target(quota(codex, claude), "openai", 650000, 800000)
  expect(auto(0, 20)).toBe(800000)
  expect(auto(38, 0)).toBe(650000)
  expect(auto(45, 0)).toBe(400000)
  expect(auto(0, 95)).toBe(400000)
  expect(auto(60, 0)).toBe(250000)
  expect(target(undefined, "openai", 650000, 800000)).toBe(650000)
})

test("Max belongs only to its session and respects the input limit", () => {
  const metadata = { maxContextSession: "parent" }
  const model = { providerID: "openai", id: "gpt-6.3-astra" }
  const limit = { context: 872000, input: 872000 }
  expect(contextBudget({ id: "parent", metadata }, model, limit)?.tokens).toBe(800000)
  expect(contextBudget({ id: "parent", metadata }, model, { ...limit, input: 750000 })?.tokens).toBe(678000)
  expect(contextBudget({ id: "child", metadata }, model, limit)?.pinned).not.toBe(true)
  expect(contextBudget({ id: "parent", metadata }, { ...model, id: "gpt-6.3-astra-fast" }, limit)).toBeUndefined()
})
