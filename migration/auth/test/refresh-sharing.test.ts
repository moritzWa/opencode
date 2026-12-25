import { expect, test } from "bun:test"
import { pathToFileURL } from "node:url"
import { ACCOUNT_REFRESH, sharedAuth, SubscriptionAuth, TOKEN_URL } from "../src/auth.ts"
import { ClaudeFailure } from "../src/failure.ts"
import { gateway } from "../src/gateway.ts"

const transport = {
  SYSTEM_IDENTITY: "fixture",
  buildRequestHeaders: (_request: Request, _init: RequestInit, token: string) => new Headers({ authorization: token }),
  transformBody: (body: string) => body,
  transformResponseStream: (response: Response) => response,
  getExcludedBetas: () => new Set<string>(),
  LONG_CONTEXT_BETAS: [],
  isLongContextError: () => false,
  getNextBetaToExclude: () => null,
  addExcludedBeta: () => {},
} as never

test("refresh uses the current Claude CLI endpoint and does not reuse an old-host coordinator", () => {
  expect(TOKEN_URL).toBe("https://platform.claude.com/v1/oauth/token")
  const key = crypto.randomUUID()
  const store = {
    read: async () => ({ accessToken: "fixture", refreshToken: "fixture", expiresAt: 0 }),
    write: async () => true,
  }
  const old = sharedAuth(key, { store, tokenURL: "https://claude.ai/v1/oauth/token" })
  const current = sharedAuth(key, { store })
  const explicit = sharedAuth(key, { store, tokenURL: TOKEN_URL })
  try {
    expect(current.auth).not.toBe(old.auth)
    expect(current.auth).toBe(explicit.auth)
  } finally { old.release(); current.release(); explicit.release() }
})

test("separately evaluated Location modules share the same refresh and error identity", async () => {
  const second = await import(pathToFileURL(import.meta.dir + "/../src/auth.ts").href + "?location=" + crypto.randomUUID())
  const errors = await import(pathToFileURL(import.meta.dir + "/../src/failure.ts").href + "?location=" + crypto.randomUUID())
  expect(errors.ClaudeFailure).toBe(ClaudeFailure)
  let calls = 0
  let saved = { accessToken: "expired", refreshToken: "fixture", expiresAt: 0 }
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const endpoint = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    calls++
    entered.resolve()
    await release.promise
    return Response.json({ access_token: "fresh", expires_in: 3600 })
  } })
  const options = { ...ACCOUNT_REFRESH, tokenURL: endpoint.url.toString(), store: {
    read: async () => saved,
    write: async (next: typeof saved) => { saved = next; return true },
  } }
  const key = crypto.randomUUID()
  const first = sharedAuth(key, options)
  const other = second.sharedAuth(key, options)
  try {
    expect(first.auth).toBe(other.auth)
    const a = first.auth.credentials(new AbortController().signal)
    const b = other.auth.credentials(new AbortController().signal)
    await entered.promise
    release.resolve()
    expect((await a).accessToken).toBe("fresh")
    expect((await b).accessToken).toBe("fresh")
    expect(calls).toBe(1)
  } finally { release.resolve(); first.release(); other.release(); await endpoint.stop(true) }
})

test("throttled accounts do not prevent reaching the fourth Claude subscription", async () => {
  const refreshes: string[] = []
  const endpoint = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname === "/token") {
      const token = (await request.formData()).get("refresh_token") as string
      refreshes.push(token)
      return token === "fourth"
        ? Response.json({ access_token: "fourth-fresh", expires_in: 3600 })
        : Response.json({ error: "rate_limit_error" }, { status: 429 })
    }
    return Response.json({ token: request.headers.get("authorization") })
  } })
  const accounts = ["first", "second", "third", "fourth"].map((source) => {
    const auth = new SubscriptionAuth({ ...ACCOUNT_REFRESH, tokenURL: new URL("/token", endpoint.url).href, store: {
      read: async () => ({ accessToken: "expired", refreshToken: source, expiresAt: 0 }),
      write: async () => true,
    } })
    return { source, credentials: (signal: AbortSignal) => auth.credentials(signal) }
  })
  const proxy = gateway({ accounts: () => accounts, transport, upstream: endpoint.url.toString() })
  try {
    const result = await fetch(proxy.url + "/messages", {
      method: "POST", headers: { "x-subscription-gateway": proxy.secret },
      body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [] }),
    })
    expect(result.status).toBe(200)
    expect(await result.json()).toEqual({ token: "fourth-fresh" })
    expect(refreshes).toEqual(["first", "second", "third", "fourth"])
  } finally { await proxy.stop(); await endpoint.stop(true) }
})

test("repeated refresh throttles back off across chats and expose the actual retry time", async () => {
  let now = 100_000
  let calls = 0
  const endpoint = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    calls++
    return Response.json({ error: "rate_limit_error" }, { status: 429 })
  } })
  const auth = new SubscriptionAuth({ ...ACCOUNT_REFRESH, now: () => now, tokenURL: endpoint.url.toString(), store: {
    read: async () => ({ accessToken: "expired", refreshToken: "fixture", expiresAt: 0 }),
    write: async () => true,
  } })
  const attempt = () => auth.credentials(new AbortController().signal).catch((error: unknown) => {
    if (!(error instanceof ClaudeFailure)) throw error
    return error.detail
  })
  try {
    expect(await attempt()).toMatchObject({ retryAfterMs: 30_000, resetsAt: 130_000 })
    now += 10_000
    expect(await attempt()).toMatchObject({ retryAfterMs: 20_000 })
    expect(calls).toBe(1)
    now = 130_000
    expect(await attempt()).toMatchObject({ retryAfterMs: 60_000, resetsAt: 190_000 })
    expect(calls).toBe(2)
  } finally { await endpoint.stop(true) }
})
