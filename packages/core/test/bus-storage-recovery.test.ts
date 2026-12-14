import { expect } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Deferred, Effect, Exit, Fiber, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { StorageFailure } from "@opencode/core/database/storage-failure"
import { StorageRecovery } from "@opencode/core/database/storage-recovery"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { EventSequenceTable, EventTable } from "@opencode/core/event/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { TestDatabase } from "./lib/database"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node]), [
  TestDatabase.replacement,
  Bus.node.replace(Bus.configured({ persist: true })),
]))
const Stored = Bus.durable({
  type: "test.storage-recovery",
  durable: { version: 1, aggregate: "id" },
  schema: { id: Schema.String, text: Schema.String },
})
const large = "x".repeat(60_000)

const fixture = Effect.gen(function* () {
  const bus = yield* Bus.Service
  const db = (yield* Database.Service).db
  yield* db.run(sql`CREATE TABLE probe (value TEXT)`).pipe(Effect.orDie)
  yield* db.run(sql`PRAGMA max_page_count = 1`).pipe(Effect.orDie)
  const blocked = Deferred.makeUnsafe<void>()
  const prepared: Array<{ id: string; created: number; seq: number }> = []
  const notified: string[] = []
  let attempts = 0
  yield* bus.project(Stored, () => Effect.die("unexpected legacy projection"), {
    prepare: (event) => Effect.sync(() => {
      prepared.push({ id: event.id, created: event.created, seq: event.durable.seq })
      return {
        replaySafe: true,
        apply: Effect.gen(function* () {
          attempts++
          yield* db.run(sql`INSERT INTO probe VALUES ('first')`).pipe(Effect.orDie)
          yield* db.run(sql`INSERT INTO probe VALUES (${event.data.text})`).pipe(Effect.orDie)
        }),
      }
    }),
  })
  yield* bus.listen((event) => Effect.sync(() => { notified.push(event.id) }))
  const waiting = (active: boolean) => { if (active) Deferred.doneUnsafe(blocked, Exit.void) }
  return { bus, db, blocked, prepared, notified, waiting, attempts: () => attempts }
})

it.effect("prepared FULL retry commits one fixed event, sequence and live notification after rollback", () =>
  Effect.gen(function* () {
    const state = yield* fixture
    const fiber = yield* state.bus.publish(Stored, { id: "aggregate", text: large }).pipe(
      Effect.provideService(StorageRecovery.Waiting, state.waiting),
      Effect.forkChild({ startImmediately: true }),
    )
    yield* Deferred.await(state.blocked)
    expect(yield* state.db.all(sql`SELECT value FROM probe`)).toEqual([])
    expect(state.notified).toEqual([])
    expect(yield* state.db.select().from(EventSequenceTable).all()).toEqual([])
    yield* state.db.run(sql`PRAGMA max_page_count = 1073741823`).pipe(Effect.orDie)
    // A different aggregate can commit while the first aggregate waits.
    const independent = yield* state.bus.publish(Stored, { id: "independent", text: "small" })
    yield* TestClock.adjust(1_000)
    const event = yield* Fiber.join(fiber)
    expect(state.attempts()).toBe(3)
    expect(state.prepared).toEqual([
      { id: event.id, created: event.created, seq: 0 },
      { id: independent.id, created: independent.created, seq: 0 },
    ])
    expect(state.notified).toEqual([independent.id, event.id])
    expect(yield* state.db.select().from(EventTable).where(eq(EventTable.aggregate_id, "aggregate")).all()).toHaveLength(1)
    expect(yield* state.db.select({ seq: EventSequenceTable.seq }).from(EventSequenceTable)
      .where(eq(EventSequenceTable.aggregate_id, "aggregate")).get()).toEqual({ seq: 0 })
  }),
)

it.effect("a mixed approved and unapproved projector never retries either callback", () =>
  Effect.gen(function* () {
    const state = yield* fixture
    let unapproved = 0
    yield* state.bus.project(Stored, () => Effect.gen(function* () {
      unapproved++
      yield* state.db.run(sql`INSERT INTO probe VALUES (${large})`).pipe(Effect.orDie)
    }))
    const exit = yield* state.bus.publish(Stored, { id: "aggregate", text: "small" }).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(StorageFailure.isFull(exit.cause)).toBe(true)
    expect(state.attempts()).toBe(1)
    expect(unapproved).toBe(1)
    expect(state.notified).toEqual([])
  }),
)

it.effect("an arbitrary commit callback disables retry even when every projector is approved", () =>
  Effect.gen(function* () {
    const state = yield* fixture
    let commits = 0
    // Small projection fits; the arbitrary hook does a write followed by a FULL write. It must run just once.
    const exit = yield* state.bus.publish(Stored, { id: "aggregate", text: "small" }, {
      commit: () => Effect.gen(function* () {
        commits++
        yield* state.db.run(sql`INSERT INTO probe VALUES (${large})`).pipe(Effect.orDie)
      }),
    }).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    expect(commits).toBe(1)
    expect(state.attempts()).toBe(1)
    expect(yield* state.db.all(sql`SELECT value FROM probe`)).toEqual([])
    expect(state.notified).toEqual([])
  }),
)

it.effect("a prepared batch and its declarative outbox DELETE are atomic and publish exactly once per event", () =>
  Effect.gen(function* () {
    const state = yield* fixture
    yield* state.db.run(sql`PRAGMA max_page_count = 1073741823`).pipe(Effect.orDie)
    yield* state.db.run(sql`CREATE TABLE outbox (id TEXT PRIMARY KEY)`).pipe(Effect.orDie)
    yield* state.db.run(sql`INSERT INTO outbox VALUES ('receipt')`).pipe(Effect.orDie)
    // Table creation may raise the minimum page count; pin it again after allocating the outbox.
    yield* state.db.run(sql`PRAGMA max_page_count = 1`).pipe(Effect.orDie)
    const fiber = yield* state.bus.publishAll([
      [Stored, { id: "aggregate", text: "notice" }],
      [Stored, { id: "aggregate", text: large }, { sqlCommit: [sql`DELETE FROM outbox WHERE id = 'receipt'`] }],
    ]).pipe(
      Effect.provideService(StorageRecovery.Waiting, state.waiting),
      Effect.forkChild({ startImmediately: true }),
    )
    yield* Deferred.await(state.blocked)
    expect(yield* state.db.all(sql`SELECT id FROM outbox`)).toEqual([{ id: "receipt" }])
    expect(yield* state.db.all(sql`SELECT value FROM probe`)).toEqual([])
    yield* state.db.run(sql`PRAGMA max_page_count = 1073741823`).pipe(Effect.orDie)
    yield* TestClock.adjust(1_000)
    const events = yield* Fiber.join(fiber)
    expect(state.prepared.map((item) => item.seq)).toEqual([0, 1])
    expect(state.notified).toEqual(events.map((event) => event.id))
    expect(yield* state.db.all(sql`SELECT id FROM outbox`)).toEqual([])
    expect(yield* state.db.select().from(EventTable).all()).toHaveLength(2)
    expect(yield* state.db.select({ seq: EventSequenceTable.seq }).from(EventSequenceTable).get()).toEqual({ seq: 1 })
  }),
)
