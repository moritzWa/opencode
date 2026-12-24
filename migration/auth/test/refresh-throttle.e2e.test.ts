import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const executable = process.env.RETURN_E2E_CLI
const e2e = executable ? test : test.skip

e2e("an exhausted refresh throttle retries the original Claude turn without sending its history to Codex", async () => {
  const directory = mkdtempSync(join(tmpdir(), "refresh-throttle-"))
  const policy = process.env.REFRESH_THROTTLE_POLICY ?? fileURLToPath(new URL("../src/policy.ts", import.meta.url))
  let claude = 0
  let codex = 0
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname.endsWith("/responses")) {
        codex++
        return Response.json({ error: { type: "invalid_request_error", message: "Codex must not receive this turn" } }, { status: 400 })
      }
      if (!new URL(request.url).pathname.endsWith("/messages")) return new Response(null, { status: 404 })
      claude++
      if (claude === 1) return Response.json({
        type: "error",
        error: { type: "subscription.refresh_throttle", message: "Claude subscription refresh_throttle: rate_limit_error" },
        subscription: { category: "refresh_throttle", status: 429, reason: "rate_limit_error", exhausted: true, retryAfterMs: 100 },
      }, { status: 429 })
      const events = [
        { type: "message_start", message: { id: "msg_probe", type: "message", role: "assistant", content: [], model: "claude-sonnet-5-5", usage: { input_tokens: 10, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Claude retried the original request." } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 8 } },
        { type: "message_stop" },
      ]
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } })
    },
  })
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: directory,
    XDG_CONFIG_HOME: join(directory, "config"), XDG_DATA_HOME: join(directory, "data"),
    XDG_CACHE_HOME: join(directory, "cache"), XDG_STATE_HOME: join(directory, "state"),
    OPENCODE_CONFIG_DIR: join(directory, "config"), OPENCODE_DB: join(directory, "isolated.sqlite"),
    OPENCODE_SERVICE_FILE: join(directory, "service.json"), OPENCODE_PASSWORD: crypto.randomUUID(),
  }
  let server: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined
  let output: Promise<string> | undefined
  let errors: Promise<string> | undefined
  try {
    await Bun.write(join(directory, "retry-plugin/server.ts"), `
      import { Plugin, Model } from "@opencode/plugin"
      import { boundRetry, fallback } from ${JSON.stringify(policy)}
      export default Plugin.define({
        id: "test.refresh-throttle",
        async setup(ctx) {
          await ctx.session.hook("title", (event) => { event.result = "Refresh throttle probe" })
          await ctx.session.hook("retry", boundRetry)
          await ctx.session.hook("recovery", async (event) => {
            const failure = JSON.parse(event.error.response.body).subscription
            const model = fallback({ failure, failed: event.model, available: [{providerID:"openai",id:"gpt-6.1-sol"}], persistent: true })
            if (model) event.decision = {model: Model.Ref.parse(model.providerID+"/"+model.id), reason: failure.category}
          })
        }
      })
    `)
    await Bun.write(join(directory, "opencode.json"), JSON.stringify({
      providers: {
        anthropic: { settings: { apiKey: "fixture", baseURL: `http://127.0.0.1:${upstream.port}/v1` } },
        openai: { settings: { apiKey: "fixture", baseURL: `http://127.0.0.1:${upstream.port}/v1` } },
      },
      plugins: [{ package: join(directory, "retry-plugin") }],
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      compaction: { background: false },
    }))
    const portHolder = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
    const port = portHolder.port
    await portHolder.stop(true)
    server = Bun.spawn([executable!, "serve", "--service", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: directory, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true,
    })
    output = new Response(server.stdout).text()
    errors = new Response(server.stderr).text()
    const query = new URLSearchParams({ "location[directory]": directory })
    const call = async (method: string, pathname: string, body?: unknown) => {
      const registration = await Bun.file(env.OPENCODE_SERVICE_FILE).json()
      const response = await fetch(`http://127.0.0.1:${port}${pathname}?${query}`, {
        method, headers: { authorization: `Basic ${Buffer.from("opencode:" + registration.password).toString("base64")}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) throw new Error(`${method} ${pathname}: ${response.status} ${await response.text()}`)
      return response.json()
    }
    const deadline = Date.now() + 15_000
    let startupError: unknown
    while (true) {
      const plugins = await call("GET", "/api/plugin").catch((error) => { startupError = String(error); return undefined })
      const failed = plugins?.data?.filter((plugin: { state?: { status: string }; source?: { type: string } }) => plugin.source?.type !== "builtin" && plugin.state?.status === "failed")
      if (failed?.length) throw new Error(JSON.stringify(failed))
      if (JSON.stringify(plugins ?? "").includes("test.refresh-throttle")) break
      if (Date.now() > deadline || server.exitCode !== null) throw new Error("retry plugin failed to start: " + JSON.stringify({ plugins: plugins?.data?.filter((plugin: { source?: { type: string } }) => plugin.source?.type !== "builtin"), config: await call("GET", "/api/config"), startupError }))
      await Bun.sleep(100)
    }
    const session = (await call("POST", "/api/session", { model: { providerID: "anthropic", id: "claude-sonnet-5-5" } })).data
    await call("POST", `/api/session/${session.id}/prompt`, { text: "refresh throttle recovery probe" })
    let info
    do {
      info = (await call("GET", `/api/session/${session.id}`)).data
      if (info.outcome === "succeeded" || info.outcome === "failed") break
      if (Date.now() > deadline) throw new Error("original request did not settle")
      await Bun.sleep(100)
    } while (true)
    expect(info.outcome).toBe("succeeded")
    expect(info.model).toMatchObject({ providerID: "anthropic", id: "claude-sonnet-5-5" })
    expect(claude).toBe(2)
    expect(codex).toBe(0)
    const messages = (await call("GET", `/api/session/${session.id}/message`)).data
    expect(messages.filter((message: { type: string }) => message.type === "user")).toHaveLength(1)
  } finally {
    if (server) {
      const pid = server.pid
      const kill = (signal: NodeJS.Signals) => { try { process.kill(-pid, signal) } catch {} }
      const force = setTimeout(() => kill("SIGKILL"), 3000)
      try { kill("SIGTERM"); await server.exited } finally { clearTimeout(force); kill("SIGKILL") }
      if (process.env.RETURN_E2E_DEBUG) console.log((await output) + "\n" + (await errors))
    }
    await upstream.stop(true)
    rmSync(directory, { recursive: true, force: true })
  }
}, 90_000)
