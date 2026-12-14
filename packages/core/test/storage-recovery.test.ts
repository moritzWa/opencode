import { expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Cause, Deferred, Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { SqlClient } from "effect/sql"
import { EffectDrizzleSqlite } from "@opencode/core/database/drizzle"
import { sqliteLayer } from "@opencode/core/database/sqlite.bun"
import { StorageFailure } from "@opencode/core/database/storage-failure"
import { StorageRecovery } from "@opencode/core/database/storage-recovery"
import { SessionWatchdog } from "@opencode/core/session/runner/watchdog"
import { it } from "./lib/effect"

const large = "x".repeat(60_000)

const fixture = Effect.gen(function* () {
  const client = yield* SqlClient.SqlClient
  const db = yield* EffectDrizzleSqlite.makeWithDefaults()
  yield* client`CREATE TABLE probe (value TEXT)`
  yield* client`PRAGMA max_page_count = 1`
  const blocked = Deferred.makeUnsafe<void>()
  const signals: boolean[] = []
  let attempts = 0
  const attempt = db.transaction(() => Effect.gen(function* () {
    attempts++
    yield* db.run(sql`INSERT INTO probe VALUES ('first')`).pipe(Effect.orDie)
    yield* db.run(sql`INSERT INTO probe VALUES (${large})`).pipe(Effect.orDie)
  }))
  const recover = StorageRecovery.transaction(client, attempt).pipe(
    Effect.provideService(StorageRecovery.Waiting, (waiting) => {
      signals.push(waiting)
      if (waiting) Deferred.doneUnsafe(blocked, Exit.void)
    }),
  )
  return { client, recover, blocked, signals, attempts: () => attempts }
})

it.effect("FULL rolls back the first write before another fiber frees storage; only SQL is replayed", () =>
  Effect.gen(function* () {
    const state = yield* fixture
    const fiber = yield* state.recover.pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(state.blocked)
    expect(yield* state.client`SELECT value FROM probe`).toEqual([])
    expect(state.attempts()).toBe(1)
    // The failing transaction no longer owns the connection. This fiber can both repair capacity and write.
    yield* state.client`PRAGMA max_page_count = 1073741823`
    yield* state.client`INSERT INTO probe VALUES ('other')`
    yield* TestClock.adjust(1_000)
    yield* Fiber.join(fiber)
    expect(state.attempts()).toBe(2)
    expect(state.signals).toEqual([true, false])
    expect(yield* state.client`SELECT value FROM probe`).toEqual([{ value: "other" }, { value: "first" }, { value: large }])
  }).pipe(Effect.provide(sqliteLayer({ filename: ":memory:" }))),
)

it.effect("an ambient transaction cannot opt a nested callback into replay after SQLite auto-rollback", () =>
  Effect.gen(function* () {
    const state = yield* fixture
    const exit = yield* state.client.withTransaction(state.recover).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(StorageFailure.isFull(exit.cause)).toBe(true)
    expect(state.attempts()).toBe(1)
    expect(state.signals).toEqual([])
    expect(yield* state.client`SELECT value FROM probe`).toEqual([])
  }).pipe(Effect.provide(sqliteLayer({ filename: ":memory:" }))),
)

it.effect("a bounded FULL wait expires with the original storage cause, no partial rows and no stale activity", () =>
  Effect.gen(function* () {
    const state = yield* fixture
    const fiber = yield* state.recover.pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(state.blocked)
    yield* TestClock.adjust(60_000)
    const exit = yield* Fiber.join(fiber)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(StorageFailure.isFull(exit.cause)).toBe(true)
    expect(state.attempts()).toBe(61)
    expect(state.signals).toEqual([true, false])
    expect(yield* state.client`SELECT value FROM probe`).toEqual([])
  }).pipe(Effect.provide(sqliteLayer({ filename: ":memory:" }))),
)

it.effect("stop interrupts a FULL wait even inside uninterruptible publication and cannot retry later", () =>
  Effect.gen(function* () {
    const state = yield* fixture
    const fiber = yield* state.recover.pipe(Effect.uninterruptible, Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(state.blocked)
    yield* Fiber.interrupt(fiber)
    yield* state.client`PRAGMA max_page_count = 1073741823`
    yield* TestClock.adjust(60_000)
    expect(state.attempts()).toBe(1)
    expect(state.signals).toEqual([true, false])
    expect(yield* state.client`SELECT value FROM probe`).toEqual([])
  }).pipe(Effect.provide(sqliteLayer({ filename: ":memory:" }))),
)

it.effect("non-FULL failures and causes containing an unrelated defect are never classified as retryable FULL", () =>
  Effect.gen(function* () {
    const state = yield* fixture
    const full = yield* state.client`INSERT INTO probe VALUES (${large})`.pipe(Effect.sandbox, Effect.flip)
    expect(StorageFailure.isFull(full)).toBe(true)
    expect(StorageFailure.isFull(Cause.fromReasons([...full.reasons, ...Cause.die(new Error("other")).reasons]))).toBe(false)
    expect(StorageFailure.isFull(Cause.die(new Error("database or disk is full")))).toBe(false)
    expect(StorageFailure.isFull(Cause.interrupt())).toBe(false)
    let attempts = 0
    const exit = yield* StorageRecovery.transaction(state.client, Effect.suspend(() => {
      attempts++
      return state.client`INSERT INTO missing VALUES ('x')`
    })).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    expect(attempts).toBe(1)
  }).pipe(Effect.provide(sqliteLayer({ filename: ":memory:" }))),
)

it.effect("storage backpressure suppresses semantic provider silence and gives a fresh allowance afterwards", () =>
  Effect.gen(function* () {
    const activity = { at: 0, tools: 0, storage: 1 }
    const fiber = yield* SessionWatchdog.watch(activity, 100).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust(60_000)
    expect(fiber.pollUnsafe()).toBeUndefined()
    activity.storage = 0
    yield* TestClock.adjust(75)
    expect(fiber.pollUnsafe()).toBeUndefined()
    yield* TestClock.adjust(25)
    expect(Exit.isFailure(yield* Fiber.join(fiber))).toBe(true)
  }),
)
