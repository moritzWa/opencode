import { expect, test } from "bun:test"
import { classify, readFailure } from "../src/failure.ts"
import { accountCoolMs } from "../src/policy.ts"

test("a weekly window cools only until its reported reset", () => {
  expect(accountCoolMs({ category: "model_quota", reason: "rate_limit_error", quotaWindow: "7d", retryAfterMs: 60_000 })).toBe(60_000)
  expect(accountCoolMs({ category: "model_quota", reason: "rate_limit_error", quotaWindow: "7d", retryAfterMs: 60_000, resetsAt: 120_000 }, 100_000)).toBe(20_000)
  expect(accountCoolMs({ category: "model_quota", reason: "rate_limit_error", quotaWindow: "7d", resetsAt: 90_000 }, 100_000)).toBe(0)
  expect(accountCoolMs({ category: "model_quota", reason: "rate_limit_error", quotaWindow: "7d", retryAfterMs: 0 })).toBe(0)
})

test("only the rejected window supplies the reset and survives the gateway response", async () => {
  const detail = await classify(Response.json({ error: { type: "rate_limit_error" } }, {
    status: 429, headers: {
      "retry-after": "10",
      "anthropic-ratelimit-unified-7d-status": "allowed",
      "anthropic-ratelimit-unified-7d-reset": "1800000000",
      "anthropic-ratelimit-unified-5h-status": "rejected",
      "anthropic-ratelimit-unified-5h-reset": "1790000000",
    },
  }), "model")
  expect(detail).toMatchObject({ quotaWindow: "5h", resetsAt: 1790000000000, retryAfterMs: 10000 })
  expect(readFailure({ response: { body: JSON.stringify({ subscription: detail }) } })).toEqual(detail)
})

test.each(["invalid", "Infinity", "-1", ""])("invalid reset %s leaves the retry hint intact", async (reset) => {
  const detail = await classify(Response.json({ error: { type: "rate_limit_error" } }, { status: 429, headers: {
    "anthropic-ratelimit-unified-7d-status": "rejected",
    "anthropic-ratelimit-unified-7d-reset": reset, "retry-after": "10",
  } }), "model")
  expect(detail.resetsAt).toBeUndefined()
  expect(accountCoolMs(detail)).toBe(10000)
})
