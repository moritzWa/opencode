import { ServerHandoff } from "@opencode/core/codemode/handoff-signal"
import { CodeModeTool } from "@opencode/core/codemode/tool"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { Duration, Effect, Exit } from "effect"

/** Code Mode script saving takes part of the client's request budget, leaving the daemon one second. */
const PTY_TIMEOUT = Duration.seconds(1)

/**
 * The persistent PTY handoff endpoint's work: mark a Code Mode handoff in flight whether or not a daemon exists, run
 * the Code Mode hook, prepare the daemon's ticket, and answer. Concurrent requests share one run so a client retry does
 * not prepare a second ticket or save the scripts twice.
 */
export const makePersistentPtyHandoff = Effect.fn("PersistentPtyHandoff.make")(function* (input: {
  readonly pty: Pick<PersistentPty.Interface, "handoff">
  readonly handoff: ServerHandoff.Interface
  /**
   * Runs before the daemon ticket is prepared and even when there is no daemon, so Code Mode can save its scripts.
   * Returns whether it had scripts to save, which leaves the Code Mode save part of the client's request budget.
   */
  readonly prepare?: () => Effect.Effect<unknown>
  /**
   * Explicit shutdown cancels saved scripts. Preparation failure rolls them back instead.
   */
  readonly discard?: () => Effect.Effect<void>
  readonly rollback?: () => Effect.Effect<void>
  /**
   * The daemon handoff's share of the client's request budget. Defaults to 1s when `prepare` reports scripts to save,
   * and to no cap otherwise so a slower restart with only terminals behaves as before. `null` disables the cap.
   */
  readonly timeout?: Duration.Input | null
}) {
  let invalidate: Effect.Effect<void> | undefined
  // Failure resumes original waiters; only an explicit shutdown discards their work.
  const reset = (discard: boolean) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        // A rolled-back script can start again only after the handoff refusal signal is cleared.
        yield* Effect.sync(() => input.handoff.clear())
        yield* Effect.ignoreCause(
          discard
            ? (input.discard ?? (() => CodeModeTool.discardSaved))()
            : (input.rollback ?? (() => CodeModeTool.rollbackHandoff))(),
        )
        yield* Effect.suspend(() => invalidate ?? Effect.void)
      }),
    )
  const run = Effect.gen(function* () {
    // Whatever the PTY state, this server is handing its Code Mode scripts to the next one.
    yield* Effect.sync(() => input.handoff.begin())
    const preparedScripts = yield* (input.prepare ?? (() => CodeModeTool.prepareHandoff))()
    // Saving Code Mode scripts is what makes the client's budget tight; without that work the daemon may take as long
    // as it did before this signal existed.
    const timeout = input.timeout === undefined ? (preparedScripts === true ? PTY_TIMEOUT : null) : input.timeout
    const prepared = input.pty.handoff()
    const withinBudget =
      timeout === null
        ? prepared
        : prepared.pipe(
            Effect.timeoutOrElse({
              duration: timeout,
              orElse: () =>
                Effect.fail(
                  new PersistentPty.UnavailableError({ message: "process daemon handoff preparation timed out" }),
                ),
            }),
          )
    const handoff = yield* withinBudget
    return { handoff }
  }).pipe(
    // A failed or abandoned request restores the original work instead of cancelling it.
    Effect.onExit((exit) => (Exit.isFailure(exit) ? reset(false) : Effect.void)),
  )
  const [handoff, invalidated] = yield* Effect.cachedInvalidateWithTTL(run, ServerHandoff.TTL)
  invalidate = invalidated
  return {
    handoff,
    /** The client's fallback after a failed handoff: no ticket, no signal, and a later request starts over. */
    shutdown: reset(true),
  }
})
