export * as StorageRecovery from "./storage-recovery.js"

import { Clock, Context, Effect, Option } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { StorageFailure } from "./storage-failure.js"

/** Inherited by owned tool fibers; storage backpressure is not provider silence. */
export const Waiting = Context.Reference<((waiting: boolean, at: number) => void) | undefined>(
  "@opencode/StorageRecovery/Waiting",
  { defaultValue: () => undefined },
)

/**
 * Internal opt-in boundary, not a generic database retry. `attempt` MUST contain one complete transaction whose
 * callbacks have been audited as SQL-only. Preparation, tools and postcommit notifications must stay outside it.
 * Never replay inside an ambient transaction: FULL may have rolled back that entire transaction.
 */
export const transaction = <A, E, R>(
  client: SqlClient,
  attempt: Effect.Effect<A, E, R>,
) => Effect.gen(function* () {
  if (Option.isSome(yield* Effect.serviceOption(client.transactionService))) return yield* attempt
  const started = yield* Clock.currentTimeMillis
  const timeout = 60_000
  const waiting = yield* Waiting
  let backpressure = false
  const retry = (): Effect.Effect<A, E, R> => attempt.pipe(
    Effect.catchCause((cause) => Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      if (!StorageFailure.isFull(cause) || now - started >= timeout) return yield* Effect.failCause(cause)
      // `attempt` has unwound, including rollback and connection release. Only the aggregate's publication gate
      // remains held to preserve event order; other aggregates and the storage-releasing fiber remain runnable.
      if (!backpressure) {
        backpressure = true
        waiting?.(true, now)
      }
      yield* Effect.sleep(Math.min(1_000, timeout - (now - started))).pipe(Effect.interruptible)
      return yield* Effect.suspend(retry)
    })),
  )
  return yield* retry().pipe(Effect.ensuring(Effect.gen(function* () {
    if (backpressure) waiting?.(false, yield* Clock.currentTimeMillis)
  })))
})
