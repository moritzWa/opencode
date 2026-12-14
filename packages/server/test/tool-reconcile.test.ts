import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { CodeModeApi } from "@opencode/core/codemode/api"
import { Instance } from "@opencode/core/instance/service"
import { Job } from "@opencode/core/job"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionStore } from "@opencode/core/session/store"
import { Shell } from "@opencode/core/shell"
import { Agent } from "@opencode/core/agent"
import { AbsolutePath } from "@opencode/schema/schema"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import type { SessionToolReconcile } from "@opencode/schema/session-tool-reconcile"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { tempGlobalLayer } from "../../core/test/fixture/global"
import { disabledPersistentPtyLayer } from "../../core/test/fixture/persistent-pty"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const endpoint = "/api/experimental/recovery/tool/reconcile"
const headers = { authorization: "Basic " + btoa("opencode:secret"), "content-type": "application/json" }

function setup(password?: string, enabled = true, savedEnabled?: boolean, fallback = false) {
  return Effect.gen(function* () {
    const directory = (yield* tmpdirScoped()).path
    const config = path.join(directory, "config")
    yield* Effect.promise(() => fs.mkdir(config))
    yield* Effect.promise(() => fs.writeFile(path.join(config, "opencode.json"), JSON.stringify({ experimental: { storage_recovery: enabled, part_rows: true } })))
    if (savedEnabled !== undefined) yield* Effect.promise(() => fs.writeFile(path.join(directory, "opencode.json"), JSON.stringify({ experimental: { storage_recovery: savedEnabled } })))
    const app = yield* ServerFetch.makeWithContext({
      password, app: { version: "test", channel: "latest" }, database: { path: ":memory:" },
      config: { directory: config, project: true, claude: false }, models: { fetch: false }, fs: { filewatcher: false },
    }, { overrides: [Global.node.replace(tempGlobalLayer), ...(fallback ? [PersistentPty.node.replace(disabledPersistentPtyLayer)] : [])] })
    const seed = (name = "external_receipt") => Effect.gen(function* () {
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const session = yield* sessions.create({ location: { directory: AbsolutePath.make(directory) } })
      const request: SessionToolReconcile.Request = { sessionID: session.id, assistantMessageID: SessionMessage.ID.create(), callID: "receipt", verified: true, evidence: "Verified external receipt for this operation", outcome: { status: "success", text: "Verified completed operation" } }
      yield* bus.publish(SessionEvent.Step.Started, { sessionID: session.id, assistantMessageID: request.assistantMessageID, agent: Agent.defaultID, model: { providerID: Provider.ID.make("test"), id: Model.ID.make("test") }, started: 0 })
      const call = { sessionID: session.id, assistantMessageID: request.assistantMessageID, id: request.callID }
      yield* bus.publish(SessionEvent.Tool.Input.Started, { ...call, name })
      yield* bus.publish(SessionEvent.Tool.Input.Ended, { ...call, text: "{}" })
      yield* bus.publish(SessionEvent.Tool.Called, { ...call, input: { original: true }, executed: false })
      return { session, request, bus, call }
    }).pipe(Effect.provideContext(app.context))
    const post = (payload: unknown, requestHeaders: Record<string, string> = headers) => Effect.promise(() => app.handler(new Request("http://opencode.local" + endpoint, { method: "POST", headers: requestHeaders, body: JSON.stringify(payload) })))
    return { ...app, seed, post }
  })
}

it.live("operator endpoint rejects an unconfigured auth host, absent credentials and invalid credentials", () => Effect.gen(function* () {
  const open = yield* setup()
  const state = yield* open.seed()
  expect((yield* open.post(state.request)).status).toBe(401)
  const secured = yield* setup("secret")
  const seeded = yield* secured.seed()
  expect((yield* secured.post(seeded.request, { "content-type": "application/json" })).status).toBe(401)
  expect((yield* secured.post(seeded.request, { ...headers, authorization: "Basic " + btoa("opencode:wrong") })).status).toBe(401)
}))

it.live("authenticated operator route records one verified result with default persist:false and rejects conflicts and invalid requests", () => Effect.gen(function* () {
  const app = yield* setup("secret")
  const state = yield* app.seed()
  const results = yield* Effect.all([app.post(state.request), app.post(state.request)], { concurrency: "unbounded" })
  expect(results.map((result) => result.status)).toEqual([204, 204])
  expect((yield* app.post({ ...state.request, outcome: { status: "failure", detail: "A different verified outcome" } })).status).toBe(409)
  expect((yield* app.post({ ...state.request, callID: "missing" })).status).toBe(409)
  expect((yield* app.post({ ...state.request, sessionID: Session.ID.create() })).status).toBe(404)
  for (const invalid of [{ ...state.request, verified: false }, { ...state.request, evidence: " " }, { ...state.request, outcome: { status: "success", text: "continue" } }])
    expect((yield* app.post(invalid)).status).toBe(400)
  const store = yield* SessionStore.Service.pipe(Effect.provideContext(app.context))
  expect(yield* store.messages({ sessionID: state.session.id })).toMatchObject([{ content: [{ executed: false, state: { status: "completed", input: { original: true } } }] }])
}))

it.live("storage_recovery is opt-in at the saved Session Location", () => Effect.gen(function* () {
  const app = yield* setup("secret", false)
  const state = yield* app.seed()
  expect((yield* app.post(state.request)).status).toBe(403)
  const saved = yield* setup("secret", false, true)
  const enabled = yield* saved.seed()
  expect((yield* saved.post(enabled.request, { ...headers, "x-opencode-directory": "/not-the-saved-location" })).status).toBe(204)
}))

it.live("opaque durable owner data is not overridden and a Code Mode snapshot remains untouched", () => Effect.gen(function* () {
  const app = yield* setup("secret")
  const opaque = yield* app.seed()
  yield* opaque.bus.publish(SessionEvent.Tool.Durable, { ...opaque.call, data: { foreignOwner: "retained" } })
  expect((yield* app.post(opaque.request)).status).toBe(409)
  const state = yield* app.seed("execute")
  yield* state.bus.publish(SessionEvent.Tool.Durable, { ...state.call, data: { runID: "saved-owner" } })
  const global = yield* Global.Service.pipe(Effect.provideContext(app.context))
  const snapshot = path.join(global.cache, "codemode", "saved-owner.snapshot")
  yield* Effect.promise(() => fs.mkdir(path.dirname(snapshot), { recursive: true }))
  yield* Effect.promise(() => fs.writeFile(snapshot, "retained owner evidence, even if malformed"))
  expect((yield* app.post(state.request)).status).toBe(409)
  expect(yield* Effect.promise(() => fs.readFile(snapshot, "utf8"))).toBe("retained owner evidence, even if malformed")
  const active = yield* app.seed("execute")
  yield* active.bus.publish(SessionEvent.Tool.Durable, { ...active.call, data: { runID: "job-owner" } })
  const jobs = yield* Job.Service.pipe(Effect.provideContext(app.context))
  yield* jobs.start({ id: "job-owner", type: "execute", run: Effect.never })
  expect((yield* app.post(active.request)).status).toBe(409)
  yield* jobs.cancel("job-owner", { quiet: true })
}))

for (const fallback of [false, true]) it.live("exact live and retained shell owners exclude operator overwrite, including fallback=" + fallback, () => Effect.gen(function* () {
  const app = yield* setup("secret", true, undefined, fallback)
  const state = yield* app.seed("shell")
  const instances = yield* Instance.Service.pipe(Effect.provideContext(app.context))
  const shell = yield* Shell.Service.pipe(instances.provide(state.session), Effect.provideContext(app.context))
  const live = yield* Effect.acquireRelease(shell.create({ command: "sleep 600", toolCall: state.request, retain: true }), (info) => shell.stop(info.id, "killed").pipe(Effect.ignore))
  expect((yield* app.post(state.request)).status).toBe(409)
  yield* shell.stop(live.id, "killed")
  yield* shell.wait(live.id)
  yield* shell.release(live.id)
  const command = yield* shell.create({ command: "printf authoritative-shell-receipt", toolCall: state.request, retain: true })
  yield* shell.wait(command.id)
  expect((yield* app.post(state.request)).status).toBe(409)
  yield* shell.release(command.id)
  const unrelated = yield* app.seed("shell")
  const other = yield* shell.create({ command: "printf unrelated-receipt", toolCall: { ...unrelated.request, callID: "another-call" }, retain: true })
  yield* shell.wait(other.id)
  expect((yield* app.post(unrelated.request)).status).toBe(204)
  yield* shell.release(other.id)
}))

it.live("Code Mode cannot borrow the server credential to attest an operator outcome", () => Effect.gen(function* () {
  const app = yield* setup("secret")
  const state = yield* app.seed()
  const api = yield* CodeModeApi.Service.pipe(Effect.provideContext(app.context))
  for (const pathname of [endpoint, endpoint + "?location=ignored", endpoint + "/", endpoint.replace("recovery", "%72ecovery"), endpoint.replace("/recovery/", "//recovery/")]) {
    const request = new Request("http://opencode.local" + pathname, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(state.request) })
    expect((yield* api.fetch(request)).status).toBe(403)
    expect(request.headers.has("authorization")).toBe(false)
  }
  expect((yield* api.fetch(new Request("http://opencode.local" + endpoint, { method: "POST", headers, body: JSON.stringify(state.request) }))).status).toBe(403)
  expect((yield* app.post(state.request)).status).toBe(204)
}))
