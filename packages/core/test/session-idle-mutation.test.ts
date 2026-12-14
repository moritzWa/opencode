import { expect } from "bun:test"
import { SessionRunCoordinator } from "@opencode/core/session/run-coordinator"
import { Deferred, Effect, Fiber, Layer, Option } from "effect"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

it.effect("idle mutation refuses interruption cleanup, settlement and the pending-wake successor", () => Effect.gen(function* () {
  const started = yield* Deferred.make<void>()
  const cleanup = yield* Deferred.make<void>()
  const cleaning = yield* Deferred.make<void>()
  const settling = yield* Deferred.make<void>()
  const settled = yield* Deferred.make<void>()
  const successor = yield* Deferred.make<void>()
  const finish = yield* Deferred.make<void>()
  let drains = 0
  const coordinator = yield* SessionRunCoordinator.make<string, never>({
    drain: () => Effect.gen(function* () {
      drains++
      if (drains > 1) return yield* Deferred.succeed(successor, undefined).pipe(Effect.andThen(Deferred.await(finish)))
      yield* Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never), Effect.onInterrupt(() => Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(cleanup)))))
    }),
    settled: () => drains === 1 ? Deferred.succeed(settling, undefined).pipe(Effect.andThen(Deferred.await(settled))) : Effect.void,
  })
  yield* coordinator.wake("session")
  yield* Deferred.await(started)
  yield* coordinator.interrupt("session")
  yield* Deferred.await(cleaning)
  expect(Option.isNone(yield* coordinator.withIdle("session", Effect.die("must not mutate during cleanup")))).toBe(true)
  yield* coordinator.wake("session")
  yield* Deferred.succeed(cleanup, undefined)
  yield* Deferred.await(settling)
  expect(Option.isNone(yield* coordinator.withIdle("session", Effect.die("must not mutate during settlement")))).toBe(true)
  yield* Deferred.succeed(settled, undefined)
  yield* Deferred.await(successor)
  expect(Option.isNone(yield* coordinator.withIdle("session", Effect.die("must not mutate during successor")))).toBe(true)
  yield* Deferred.succeed(finish, undefined)
  yield* coordinator.awaitIdle("session")
  expect(Option.getOrUndefined(yield* coordinator.withIdle("session", Effect.succeed("idle")))).toBe("idle")
}))

it.effect("interrupted idle mutation releases admission and other keys remain independent", () => Effect.gen(function* () {
  const entered = yield* Deferred.make<void>()
  const drained = yield* Deferred.make<void>()
  const coordinator = yield* SessionRunCoordinator.make<string, never>({ drain: () => Deferred.succeed(drained, undefined) })
  const mutation = yield* coordinator.withIdle("held", Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))).pipe(Effect.forkChild)
  yield* Deferred.await(entered)
  yield* coordinator.run("independent")
  yield* Deferred.await(drained)
  const waiting = yield* coordinator.run("held").pipe(Effect.forkChild)
  yield* Fiber.interrupt(mutation)
  yield* Fiber.join(waiting)
  expect(yield* coordinator.isActive("held")).toBe(false)
}))

it.effect("each explicit run of a synchronously completing drain executes exactly once", () => Effect.gen(function* () {
  let runs = 0
  const coordinator = yield* SessionRunCoordinator.make<string, never>({ drain: () => Effect.sync(() => { runs++ }) })
  for (let index = 0; index < 100; index++) {
    yield* coordinator.run("session")
    expect(runs).toBe(index + 1)
  }
}))
