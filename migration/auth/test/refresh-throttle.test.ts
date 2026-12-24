import { expect, test } from "bun:test"
import { boundRetry, fallback } from "../src/policy.ts"

const failed = { providerID: "anthropic", id: "claude-sonnet-5-5" }
const sol = { providerID: "openai", id: "gpt-6.1-sol" }

for (const exhausted of [false, true]) {
  for (const retry of [false, true]) {
    test(`refresh throttle exhausted=${exhausted} retry=${retry} preserves Claude and Retry-After`, () => {
      const failure = { category: "refresh_throttle" as const, reason: "rate_limit_error", exhausted, retryAfterMs: 2000 }
      const event = {
        attempt: 4,
        error: {
          type: "provider.rate-limit",
          message: "Claude subscription refresh_throttle: rate_limit_error",
          response: { body: JSON.stringify({ subscription: failure }) },
        },
        decision: retry ? { retry: true as const, delay: 100 } : { retry: false as const },
      }
      boundRetry(event)
      expect(event.decision).toEqual({ retry: true, delay: 2000 })
      expect(fallback({ failure, failed, available: [sol], persistent: true })).toBeUndefined()
    })
  }
}

test("refresh retry backoff is bounded without a provider delay", () => {
  const event = {
    attempt: 100,
    error: {
      type: "provider.rate-limit",
      message: "refresh throttle",
      response: { body: JSON.stringify({ subscription: { category: "refresh_throttle", reason: "rate_limit_error", exhausted: true } }) },
    },
    decision: { retry: false as const },
  }
  boundRetry(event)
  expect(event.decision).toEqual({ retry: true, delay: 60_000 })
})
