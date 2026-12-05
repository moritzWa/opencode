import { describe, expect, test } from "bun:test"
import { AIError, ProviderInternalError, TransportError, UnknownProviderError } from "@opencode/ai/effect"
import { ModelRetry } from "@opencode/core/model-retry"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/core/provider"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionRunnerRetry } from "@opencode/core/session/runner/retry"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { Clock, Duration, Effect } from "effect"
import { TestClock } from "effect/testing"
import { it } from "./lib/effect"

const timeout = new AIError({
  reason: new TransportError({ message: "Timed out", transport: "http", operation: "request", code: "Timeout" }),
})
const internal = new AIError({ reason: new ProviderInternalError({ message: "internal" }) })
const dnsFailure = new AIError({
  reason: new TransportError({
    message: "getaddrinfo ENOTFOUND opencode.ai",
    transport: "http",
    operation: "request",
    code: "ENOTFOUND",
    url: "https://opencode.ai/zen/v1/responses",
  }),
})
const refused = new AIError({
  reason: new TransportError({
    message: "Unable to connect",
    transport: "http",
    operation: "request",
    code: "ECONNREFUSED",
  }),
})

const input = (cause: AIError) => ({
  cause,
  error: toSessionError(cause),
  agent: Agent.ID.make("build"),
  model: Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }),
  hook: () => Effect.void,
  retry: SessionRunnerRetry.isRetryable(cause),
})

// Decisions for `count` consecutive failures of the same cause within one step.
const decisions = (cause: AIError, count: number) =>
  Effect.gen(function* () {
    const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
    const results: boolean[] = []
    for (let i = 0; i < count; i++) results.push((yield* policy(input(cause))).retry)
    return results
  })

describe("SessionRunnerRetry.policy", () => {
  it.effect("stops retrying transport timeouts after three attempts", () =>
    Effect.gen(function* () {
      expect(yield* decisions(timeout, 4)).toEqual([true, true, true, false])
    }),
  )

  it.effect("keeps the general allowance for other transient failures", () =>
    Effect.gen(function* () {
      expect(yield* decisions(internal, 11)).toEqual([...Array(10).fill(true), false])
    }),
  )

  it.effect("waits out long network outages without extending provider failure retries", () =>
    Effect.gen(function* () {
      expect(yield* decisions(refused, 721)).toEqual([...Array(720).fill(true), false])
    }),
  )

  it.effect("recognizes native network codes beneath provider wrappers", () =>
    Effect.gen(function* () {
      const wrapped = new AIError({
        reason: new UnknownProviderError({
          message: "provider request failed",
          cause: { cause: { cause: { code: "ECONNRESET" } } },
        }),
      })
      expect(yield* decisions(wrapped, 12)).toEqual(Array(12).fill(true))
    }),
  )

  it.effect("waits out network outages a local proxy reports with the upstream's code", () =>
    Effect.gen(function* () {
      const proxied = new AIError({
        reason: new ProviderInternalError({
          message: "Claude subscription upstream_network: ENOTFOUND",
          body: JSON.stringify({ type: "error", error: { type: "subscription.upstream_network", code: "ENOTFOUND" } }),
        }),
      })
      expect(yield* decisions(proxied, 721)).toEqual(Array(721).fill(true))
    }),
  )
  it.effect("keeps retrying an unreachable host past the bounded budgets with gaps of at most 30 seconds", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      const started = yield* Clock.currentTimeMillis
      while ((yield* Clock.currentTimeMillis) - started < Duration.toMillis("8 hours")) {
        const decision = yield* policy(input(dnsFailure))
        if (!decision.retry) throw new Error("A DNS outage ended the active turn")
        expect(decision.delay).toBeGreaterThanOrEqual(1_600)
        expect(decision.delay).toBeLessThanOrEqual(30_000)
        yield* TestClock.adjust(Duration.millis(decision.delay))
      }
    }),
  )

  it.effect("keeps the deadline for buffered calls and respects non-retryable session failures", () =>
    Effect.gen(function* () {
      const buffered = yield* ModelRetry.policy()
      expect((yield* buffered({ cause: dnsFailure, retry: true }))?.retry).toBe(true)
      yield* TestClock.adjust("61 minutes")
      expect(yield* buffered({ cause: dnsFailure, retry: true })).toBeUndefined()

      const session = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      expect((yield* session({ ...input(dnsFailure), retry: false })).retry).toBe(false)
    }),
  )

  it.effect("keeps refused connections on the fork's network allowance", () =>
    Effect.gen(function* () {
      expect(ModelRetry.isUnreachable(refused)).toBe(false)
      expect(yield* decisions(refused, 11)).toEqual(Array(11).fill(true))
    }),
  )

  it.effect("doesn't spend the general allowance on an unreachable host", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      for (let i = 0; i < 20; i++) expect((yield* policy(input(dnsFailure))).retry).toBe(true)
      const results: boolean[] = []
      for (let i = 0; i < 11; i++) results.push((yield* policy(input(internal))).retry)
      expect(results).toEqual([...Array(10).fill(true), false])
    }),
  )
})

describe("ModelRetry.retryOneShot", () => {
  it.effect("doesn't replay a call whose response was cut off by the network going down", () =>
    Effect.gen(function* () {
      let calls = 0
      const cutOff = new AIError({
        reason: new TransportError({
          message: "Network is down",
          transport: "http",
          operation: "read",
          code: "ENETDOWN",
        }),
      })
      yield* ModelRetry.retryOneShot(Effect.suspend(() => (calls++, Effect.fail(cutOff)))).pipe(Effect.flip)
      expect(calls).toBe(1)
    }),
  )
})

describe("toSessionError", () => {
  test("names the network when the provider's host can't be reached", () => {
    expect(toSessionError(dnsFailure)).toEqual({
      type: "provider.transport",
      message: "Can't reach opencode.ai. Check the network connection. (getaddrinfo ENOTFOUND opencode.ai)",
    })
    expect(toSessionError(refused)).toEqual({ type: "provider.transport", message: "Unable to connect" })
  })
})
