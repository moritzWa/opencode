import { describe, expect, test } from "bun:test"
import { gateway } from "../src/gateway.ts"
import type { legacy } from "../src/legacy.ts"

const transport = {
  SYSTEM_IDENTITY: "test-identity",
  buildRequestHeaders: (_request: Request, _init: RequestInit, token: string) => new Headers({ authorization: `Bearer ${token}` }),
  transformBody: (body: string) => body,
  transformResponseStream: (response: Response) => response,
  getExcludedBetas: () => new Set<string>(),
  isLongContextError: () => false,
  getNextBetaToExclude: () => null,
  addExcludedBeta: () => {},
  LONG_CONTEXT_BETAS: [],
} as unknown as Awaited<ReturnType<typeof legacy>>["transport"]

function quota() {
  return Response.json(
    { type: "error", error: { type: "rate_limit_error", message: "limit" } },
    { status: 429, headers: { "anthropic-ratelimit-unified-5h-status": "rejected" } },
  )
}

describe("claude account rotation", () => {
  test.each(["retry-after", "window-reset"])("an available subscription returns after its %s, not seven days later", async (hint) => {
    const seen: string[] = []
    let exhausted = true
    const upstream = Bun.serve({ port: 0, fetch(request) {
      const token = request.headers.get("authorization") ?? ""
      seen.push(token)
      if (token === "Bearer recovered" && !exhausted) return Response.json({ content: [{ type: "text", text: "ok" }] })
      return Response.json({ error: { type: "rate_limit_error" } }, { status: 429, headers: {
        "anthropic-ratelimit-unified-7d-status": "rejected",
        ...(token === "Bearer recovered" ? hint === "retry-after" ? { "retry-after": "0" } : { "anthropic-ratelimit-unified-7d-reset": String(Math.floor(Date.now() / 1000)) } : {}),
      } })
    } })
    const proxy = gateway({ accounts: () => [
      { source: "claude2", credentials: async () => ({ accessToken: "recovered" }) },
      { source: "claude", credentials: async () => ({ accessToken: "exhausted1" }) },
      { source: "claude3", credentials: async () => ({ accessToken: "exhausted3" }) },
    ], transport, upstream: upstream.url.toString() })
    const send = () => fetch(`${proxy.url}/messages`, { method: "POST", headers: { "x-subscription-gateway": proxy.secret }, body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [] }) })
    try {
      const first = await send()
      expect(first.status).toBe(429)
      await first.body?.cancel()
      expect(seen).toEqual(["Bearer recovered", "Bearer exhausted1", "Bearer exhausted3"])
      exhausted = false
      seen.length = 0
      const second = await send()
      expect(second.status).toBe(200)
      expect(await second.json()).toMatchObject({ content: [{ text: "ok" }] })
      expect(seen).toEqual(["Bearer recovered"])
    } finally { upstream.stop(true); proxy.stop() }
  })

  test("a used-up account is retried on the next account, then skipped", async () => {
    const seen: string[] = []
    const upstream = Bun.serve({
      port: 0,
      fetch(request) {
        const token = request.headers.get("authorization") ?? ""
        seen.push(token)
        if (token === "Bearer dead") return quota()
        return Response.json({ id: "msg", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }] })
      },
    })
    const proxy = gateway({
      accounts: () => [
        { source: "primary", credentials: async () => ({ accessToken: "dead" }) },
        { source: "second", credentials: async () => ({ accessToken: "live" }) },
      ],
      transport,
      upstream: upstream.url.toString(),
    })
    const first = await fetch(`${proxy.url}/messages`, {
      method: "POST",
      headers: { "x-subscription-gateway": proxy.secret, "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [] }),
    })
    expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({ content: [{ text: "ok" }] })
    expect(seen).toEqual(["Bearer dead", "Bearer live"])
    seen.length = 0
    const second = await fetch(`${proxy.url}/messages`, {
      method: "POST",
      headers: { "x-subscription-gateway": proxy.secret, "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [] }),
    })
    expect(second.status).toBe(200)
    expect(seen).toEqual(["Bearer live"])
    upstream.stop(true)
    proxy.stop()
  })

  test("a short rate limit does not switch accounts", async () => {
    const seen: string[] = []
    const upstream = Bun.serve({
      port: 0,
      fetch(request) {
        seen.push(request.headers.get("authorization") ?? "")
        return Response.json({ type: "error", error: { type: "rate_limit_error", message: "slow down" } }, { status: 429 })
      },
    })
    const proxy = gateway({
      accounts: () => [
        { source: "primary", credentials: async () => ({ accessToken: "dead" }) },
        { source: "second", credentials: async () => ({ accessToken: "live" }) },
      ],
      transport,
      upstream: upstream.url.toString(),
    })
    const response = await fetch(`${proxy.url}/messages`, {
      method: "POST",
      headers: { "x-subscription-gateway": proxy.secret, "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [] }),
    })
    expect(response.status).toBe(429)
    expect(seen).toEqual(["Bearer dead"])
    upstream.stop(true)
    proxy.stop()
  })
})
