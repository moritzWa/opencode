import { expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { EventTable } from "@opencode/core/event/sql"
import { Flag } from "@opencode/core/flag"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunCoordinator } from "@opencode/core/session/run-coordinator"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionToolReconcile } from "@opencode/core/session/tool-reconcile"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Request } from "@opencode/schema/session-tool-reconcile"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { and, eq } from "drizzle-orm"
import { Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect"
import { TestDatabase } from "./lib/database"
import { testEffect } from "./lib/effect"

const testLayer = (persist: boolean) => Layer.mergeAll(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node]), [
    TestDatabase.replacement, Bus.node.replace(Bus.configured({ persist })),
  ]),
  Flag.testLayer([new Document({ type: "document", info: new Info({ experimental: new ConfigExperimental.Info({ part_rows: true }) }) })]),
)
const it = testEffect(testLayer(true))
const withoutLog = testEffect(testLayer(false))

const fixture = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const bus = yield* Bus.Service
  const request: Request = { sessionID: Session.ID.create(), assistantMessageID: SessionMessage.ID.create(), callID: "verified-call", verified: true, evidence: "Read the external receipt and matched the operation ID", outcome: { status: "success", text: "Receipt confirms completion" } }
  yield* db.insert(ProjectTable).values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] }).run()
  yield* db.insert(SessionTable).values({ id: request.sessionID, project_id: Project.ID.global, slug: "orphan", directory: "/project", version: "test" }).run()
  yield* bus.publish(SessionEvent.Step.Started, { sessionID: request.sessionID, assistantMessageID: request.assistantMessageID, agent: Agent.defaultID, model: { providerID: Provider.ID.make("test"), id: Model.ID.make("test") }, started: 0 })
  const call = { sessionID: request.sessionID, assistantMessageID: request.assistantMessageID, id: request.callID }
  yield* bus.publish(SessionEvent.Tool.Input.Started, { ...call, name: "receipt_writer" })
  yield* bus.publish(SessionEvent.Tool.Input.Ended, { ...call, text: JSON.stringify({ operation: "original" }) })
  yield* bus.publish(SessionEvent.Tool.Called, { ...call, input: { operation: "original" }, executed: true, native: { test: { itemID: "native-original" } } })
  const coordinator = yield* SessionRunCoordinator.make<Session.ID, never>({ drain: () => Effect.void })
  const make = (orphan: Parameters<typeof SessionToolReconcile.make>[0]["orphan"] = () => Effect.void) => SessionToolReconcile.make({ db, bus, execution: coordinator, orphan })
  const read = Effect.gen(function* () {
    const row = yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, request.assistantMessageID)).get().pipe(Effect.orDie)
    if (!row) return yield* Effect.die("missing fixture message")
    return yield* SessionHistory.loadMessageRow(db, row)
  })
  const terminals = db.select().from(EventTable).where(and(eq(EventTable.aggregate_id, request.sessionID), eq(EventTable.type, Bus.versionedType(SessionEvent.Tool.Success.type, SessionEvent.Tool.Success.durable.version)))).all().pipe(Effect.orDie)
  return { db, bus, request, coordinator, make, read, terminals }
})

it.effect("concurrent exact attestations publish one canonical result and retain input/native/executed", () => Effect.gen(function* () {
  const state = yield* fixture
  const reconcile = state.make()
  yield* Effect.all([reconcile(state.request), reconcile(state.request)], { concurrency: "unbounded" })
  expect(yield* state.terminals).toHaveLength(1)
  expect(yield* state.read).toMatchObject({ content: [{ id: state.request.callID, executed: true, native: { test: { itemID: "native-original" } }, state: { status: "completed", input: { operation: "original" }, content: [{ type: "text", text: "Receipt confirms completion" }], metadata: { operatorReconciliation: { verified: true, evidence: state.request.evidence, outcome: state.request.outcome } } } }] })
  const conflict = yield* reconcile({ ...state.request, outcome: { status: "failure", detail: "Different receipt" } }).pipe(Effect.exit)
  expect(Exit.isFailure(conflict)).toBe(true)
  expect(yield* state.terminals).toHaveLength(1)
}))

it.effect("records a verified failure without provider/tool execution", () => Effect.gen(function* () {
  const state = yield* fixture
  yield* state.make()({ ...state.request, outcome: { status: "failure", detail: "External operation returned an audited failure" } })
  expect(yield* state.read).toMatchObject({ content: [{ state: { status: "error", input: { operation: "original" }, error: { type: "tool.operator-verified-failure", message: "External operation returned an audited failure" } } }] })
  expect(yield* state.terminals).toHaveLength(0)
}))

it.effect("rejects wrong session/message/call and normal terminal results", () => Effect.gen(function* () {
  const state = yield* fixture
  for (const request of [{ ...state.request, sessionID: Session.ID.create() }, { ...state.request, assistantMessageID: SessionMessage.ID.create() }, { ...state.request, callID: "missing" }])
    expect(Exit.isFailure(yield* state.make()(request).pipe(Effect.exit))).toBe(true)
  yield* state.bus.publish(SessionEvent.Tool.Success, { sessionID: state.request.sessionID, assistantMessageID: state.request.assistantMessageID, id: state.request.callID, executed: true, content: [{ type: "text", text: "Receipt confirms completion" }] })
  expect(Exit.isFailure(yield* state.make()(state.request).pipe(Effect.exit))).toBe(true)
  expect(yield* state.terminals).toHaveLength(1)
}))

it.effect("retained owner refusal leaves RUNNING evidence unchanged", () => Effect.gen(function* () {
  const state = yield* fixture
  const before = yield* state.read
  const result = yield* state.make(() => new SessionToolReconcile.ConflictError({ message: "Authoritative owner retained" }))(state.request).pipe(Effect.exit)
  expect(Exit.isFailure(result)).toBe(true)
  expect(yield* state.read).toEqual(before)
  expect(yield* state.terminals).toHaveLength(0)
}))

it.effect("publication excludes resume/wake, but an idle interrupt never waits for its admission lease", () => Effect.gen(function* () {
  const state = yield* fixture
  const publishing = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  const drained: string[] = []
  const coordinator = yield* SessionRunCoordinator.make<Session.ID, never>({ drain: () => Effect.sync(() => { drained.push("drain") }) })
  yield* state.bus.listen((event) => event.type === SessionEvent.Tool.Success.type ? Deferred.succeed(publishing, undefined).pipe(Effect.andThen(Deferred.await(release))) : Effect.void)
  const reconcile = SessionToolReconcile.make({ db: state.db, bus: state.bus, execution: coordinator, orphan: () => Effect.void })
  const mutation = yield* reconcile(state.request).pipe(Effect.forkChild)
  yield* Deferred.await(publishing)
  const run = yield* coordinator.run(state.request.sessionID).pipe(Effect.forkChild)
  const wake = yield* coordinator.wake(state.request.sessionID).pipe(Effect.forkChild)
  yield* Effect.yieldNow
  expect(drained).toEqual([])
  // Production interrupt calls these inside a DB transaction: neither may acquire admission.
  yield* state.db.transaction(() => Effect.gen(function* () {
    expect(yield* coordinator.isActive(state.request.sessionID)).toBe(false)
    expect(yield* coordinator.interrupt(state.request.sessionID)).toBe(false)
  })).pipe(Effect.orDie)
  yield* Deferred.succeed(release, undefined)
  yield* Effect.all([Fiber.join(mutation), Fiber.join(run), Fiber.join(wake)])
  expect(drained.length).toBeGreaterThan(0)
  expect(yield* state.terminals).toHaveLength(1)
}))

it.effect("exact retry remains read-only during newer active execution", () => Effect.gen(function* () {
  const state = yield* fixture
  const started = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  const coordinator = yield* SessionRunCoordinator.make<Session.ID, never>({ drain: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))) })
  const reconcile = SessionToolReconcile.make({ db: state.db, bus: state.bus, execution: coordinator, orphan: () => Effect.void })
  yield* reconcile(state.request)
  yield* coordinator.wake(state.request.sessionID)
  yield* Deferred.await(started)
  yield* reconcile(state.request)
  expect(yield* state.terminals).toHaveLength(1)
  yield* Deferred.succeed(release, undefined)
  yield* coordinator.awaitIdle(state.request.sessionID)
}))

it.effect("request rejects missing attestation, blanks and generic continuation instructions", () => Effect.gen(function* () {
  const state = yield* fixture
  for (const invalid of [{ ...state.request, verified: false }, { ...state.request, evidence: " " }, { ...state.request, outcome: { status: "success", text: "continue" } }, { ...state.request, outcome: { status: "failure", detail: "retry" } }])
    expect(Schema.is(Request)(invalid)).toBe(false)
}))

it.effect("ordinary tool metadata cannot spoof an operator attestation", () => Effect.gen(function* () {
  const state = yield* fixture
  yield* state.bus.publish(SessionEvent.Tool.Success, {
    sessionID: state.request.sessionID, assistantMessageID: state.request.assistantMessageID, id: state.request.callID,
    executed: true, content: [{ type: "text", text: "Receipt confirms completion" }],
    metadata: { operatorReconciliation: { verified: true, evidence: state.request.evidence, outcome: state.request.outcome } },
  })
  expect(Exit.isFailure(yield* state.make()(state.request).pipe(Effect.exit))).toBe(true)
  expect(yield* state.terminals).toHaveLength(1)
}))

it.effect("retained marker does not make a different terminal outcome an exact retry", () => Effect.gen(function* () {
  const state = yield* fixture
  yield* state.make()(state.request)
  const message = yield* state.read
  if (message.type !== "assistant") return yield* Effect.die("missing assistant")
  const content = message.content.map((part) => part.type === "tool" && part.state.status === "completed" ? { ...part, state: { ...part.state, content: [{ type: "text", text: "Different actual outcome" }] as const } } : part)
  yield* state.bus.publish(SessionEvent.MessageContentUpdated, { sessionID: state.request.sessionID, messageID: state.request.assistantMessageID, content: Schema.encodeSync(Schema.Array(SessionMessage.AssistantContent))(content) })
  expect(Exit.isFailure(yield* state.make()(state.request).pipe(Effect.exit))).toBe(true)
}))

it.effect("streaming input is never treated as a completed external operation", () => Effect.gen(function* () {
  const state = yield* fixture
  yield* state.bus.publish(SessionEvent.Tool.Input.Started, { sessionID: state.request.sessionID, assistantMessageID: state.request.assistantMessageID, id: "streaming", name: "incomplete" })
  expect(Exit.isFailure(yield* state.make()({ ...state.request, callID: "streaming" }).pipe(Effect.exit))).toBe(true)
}))

withoutLog.effect("idempotency works with the default disabled event log", () => Effect.gen(function* () {
  const state = yield* fixture
  yield* state.make()(state.request)
  yield* state.make()(state.request)
  expect(yield* state.terminals).toEqual([])
  expect(yield* state.read).toMatchObject({ content: [{ state: { status: "completed", metadata: { operatorReconciliation: { verified: true } } } }] })
}))

withoutLog.effect("default event-log mode rejects an ordinary result with spoofed reserved metadata", () => Effect.gen(function* () {
  const state = yield* fixture
  yield* state.bus.publish(SessionEvent.Tool.Success, { sessionID: state.request.sessionID, assistantMessageID: state.request.assistantMessageID, id: state.request.callID, executed: true, content: [{ type: "text", text: "Receipt confirms completion" }], metadata: { operatorReconciliation: { verified: true, evidence: state.request.evidence, outcome: state.request.outcome } } })
  expect(Exit.isFailure(yield* state.make()(state.request).pipe(Effect.exit))).toBe(true)
  expect(yield* state.read).toMatchObject({ content: [{ state: { status: "completed", metadata: {} } }] })
}))

it.effect("a concurrent revert cannot turn reconciliation into a successful no-op publication", () => Effect.gen(function* () {
  const state = yield* fixture
  const probing = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  const reconcile = state.make(() => Deferred.succeed(probing, undefined).pipe(Effect.andThen(Deferred.await(release))))
  const mutation = yield* reconcile(state.request).pipe(Effect.exit, Effect.forkChild)
  yield* Deferred.await(probing)
  yield* state.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: state.request.sessionID, to: state.request.assistantMessageID })
  yield* Deferred.succeed(release, undefined)
  expect(Exit.isFailure(yield* Fiber.join(mutation))).toBe(true)
  expect(yield* state.terminals).toHaveLength(0)
}))

it.effect("a concurrently edited running input aborts the operator transaction", () => Effect.gen(function* () {
  const state = yield* fixture
  const probing = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  const mutation = yield* state.make(() => Deferred.succeed(probing, undefined).pipe(Effect.andThen(Deferred.await(release))))(state.request).pipe(Effect.exit, Effect.forkChild)
  yield* Deferred.await(probing)
  const message = yield* state.read
  if (message.type !== "assistant") return yield* Effect.die("missing assistant")
  const content = message.content.map((part) => part.type === "tool" && part.state.status === "running" ? { ...part, state: { ...part.state, input: { operation: "changed" } } } : part)
  yield* state.bus.publish(SessionEvent.MessageContentUpdated, { sessionID: state.request.sessionID, messageID: state.request.assistantMessageID, content: Schema.encodeSync(Schema.Array(SessionMessage.AssistantContent))(content) })
  yield* Deferred.succeed(release, undefined)
  expect(Exit.isFailure(yield* Fiber.join(mutation))).toBe(true)
  expect(yield* state.terminals).toHaveLength(0)
  expect(yield* state.read).toMatchObject({ content: [{ state: { status: "running", input: { operation: "changed" } } }] })
}))

it.effect("reconciles a RUNNING call inside a failed assistant without rewriting the primary provider error", () => Effect.gen(function* () {
  const state = yield* fixture
  const error = { type: "provider.failed", message: "Original provider failure" }
  yield* state.bus.publish(SessionEvent.Step.Failed, { sessionID: state.request.sessionID, assistantMessageID: state.request.assistantMessageID, error })
  yield* state.make()(state.request)
  expect(yield* state.read).toMatchObject({ error, finish: "error", content: [{ state: { status: "completed" } }] })
  expect(yield* state.terminals).toHaveLength(1)
}))
