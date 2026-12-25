import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const executable = process.env.RETURN_E2E_CLI
const e2e = executable ? test : test.skip

e2e("two real server Locations share one pending refresh across module reloads", async () => {
  const directory = mkdtempSync(join(tmpdir(), "refresh-sharing-"))
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let requests = 0
  const token = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    requests++
    entered.resolve()
    await release.promise
    return Response.json({ access_token: "fixture-fresh", expires_in: 3600 })
  } })
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: directory,
    XDG_CONFIG_HOME: join(directory, "config"), XDG_DATA_HOME: join(directory, "data"),
    XDG_CACHE_HOME: join(directory, "cache"), XDG_STATE_HOME: join(directory, "state"),
    OPENCODE_CONFIG_DIR: join(directory, "config"), OPENCODE_DB: join(directory, "isolated.sqlite"),
    OPENCODE_SERVICE_FILE: join(directory, "service.json"), OPENCODE_PASSWORD: crypto.randomUUID(),
  }
  const leaseLog = join(directory, "leases.txt")
  const locations = ["a", "b"].map((name) => {
    const result = join(directory, name)
    mkdirSync(result)
    return result
  })
  let server: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined
  let output: Promise<string> | undefined
  let errors: Promise<string> | undefined
  try {
    await Bun.write(join(directory, "probe/server.ts"), `
      import { appendFileSync } from "node:fs"
      import { sharedAuth, ACCOUNT_REFRESH } from ${JSON.stringify(fileURLToPath(new URL("../src/auth.ts", import.meta.url)))}
      export default {
        id: "test.refresh-sharing",
        async setup() {
          let stored = { accessToken:"expired", refreshToken:"fixture", expiresAt:0 }
          const entry = sharedAuth("fixture-location-sharing", {
            ...ACCOUNT_REFRESH, tokenURL: ${JSON.stringify(token.url.toString())},
            store: { read:async()=>stored, write:async(next)=>{stored=next;return true} }
          })
          appendFileSync(${JSON.stringify(leaseLog)}, "lease\\n")
          try { await entry.auth.credentials(new AbortController().signal) }
          catch(error) { entry.release(); throw error }
          return () => entry.release()
        }
      }
    `)
    await Bun.write(join(directory, "opencode.json"), JSON.stringify({ plugins: [{ package: join(directory, "probe") }] }))
    const holder = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
    const port = holder.port
    await holder.stop(true)
    server = Bun.spawn([executable!, "serve", "--service", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: directory, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true,
    })
    output = new Response(server.stdout).text()
    errors = new Response(server.stderr).text()
    const call = async (location: string, pathname: string) => {
      const registration = await Bun.file(env.OPENCODE_SERVICE_FILE).json()
      const query = new URLSearchParams({ "location[directory]": location })
      const response = await fetch(`http://127.0.0.1:${port}${pathname}?${query}`, {
        headers: { authorization: `Basic ${Buffer.from("opencode:" + registration.password).toString("base64")}` },
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) throw new Error(await response.text())
      return response.json()
    }
    const deadline = Date.now() + 30_000
    while (!(await Bun.file(env.OPENCODE_SERVICE_FILE).exists())) {
      if (Date.now() > deadline || server.exitCode !== null) throw new Error("isolated server failed to start")
      await Bun.sleep(50)
    }
    await call(locations[0], "/api/plugin")
    await Promise.race([entered.promise, Bun.sleep(5000).then(() => { throw new Error("first refresh never started") })])
    await call(locations[1], "/api/plugin")
    while ((await Bun.file(leaseLog).text()).trim().split("\n").length < 2) {
      if (Date.now() > deadline) throw new Error("second Location did not lease refresh")
      await Bun.sleep(50)
    }
    expect(requests).toBe(1)
    release.resolve()
    for (const location of locations) {
      while (true) {
        const plugins = (await call(location, "/api/plugin")).data
        const probe = plugins.find((plugin: { id?: string }) => plugin.id === "test.refresh-sharing")
        if (probe?.state?.status === "active") break
        if (probe?.state?.status === "failed" || Date.now() > deadline) throw new Error(JSON.stringify(probe))
        await Bun.sleep(50)
      }
    }
    expect(requests).toBe(1)
  } finally {
    release.resolve()
    if (server) {
      const pid = server.pid
      const kill = (signal: NodeJS.Signals) => { try { process.kill(-pid, signal) } catch {} }
      const force = setTimeout(() => kill("SIGKILL"), 3000)
      try { kill("SIGTERM"); await server.exited } finally { clearTimeout(force); kill("SIGKILL") }
      if (process.env.RETURN_E2E_DEBUG) console.log((await output) + "\n" + (await errors))
    }
    await token.stop(true)
    rmSync(directory, { recursive: true, force: true })
  }
}, 60_000)
