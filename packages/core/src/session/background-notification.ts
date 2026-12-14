export * as BackgroundNotification from "./background-notification.js"

import { and, desc, eq, sql } from "drizzle-orm"
import { Context, Effect, Option } from "effect"
import type { Event } from "@opencode/schema/event"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { Job } from "../job.js"
import { JobTable } from "../job/sql.js"
import { SessionEvent } from "./event.js"
import { SessionInbox } from "./inbox.js"
import { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionMessageTable } from "./sql.js"

// Delivery and explicit acknowledgement share a fence. Never infer acknowledgement
// from a log read, a job ID mentioned in text, or a still-running job's output.
const locks = KeyedMutex.makeUnsafe<SessionMessage.ID>()

type Receipt = {
  readonly notificationID: SessionMessage.ID
  publish?: (data: Event.Data<typeof SessionEvent.Tool.Success>) => Effect.Effect<void>
  published?: boolean
}
export const Current = Context.Reference<Receipt | undefined>("@opencode/BackgroundNotification/Current", {
  defaultValue: () => undefined,
})

/** Holds delivery until the result is durably published, not merely returned by execute. */
export const guard = <A, E, R>(
  sessionID: SessionSchema.ID,
  call: { readonly name: string; readonly input: unknown },
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    if (
      call.name !== "background_result" ||
      typeof call.input !== "object" ||
      call.input === null ||
      !("jobID" in call.input) ||
      typeof call.input.jobID !== "string"
    )
      return yield* effect
    const service = yield* Effect.serviceOption(Job.Service)
    if (Option.isNone(service)) return yield* effect
    const jobs = service.value
    const jobID = call.input.jobID
    const background = (yield* jobs.pendingBackground).find(
      (job) =>
        job.id === jobID &&
        (job.recovery.kind === "shell" || job.recovery.kind === "codemode") &&
        job.recovery.sessionID === sessionID,
    )
    const admission = yield* Effect.serviceOption(SessionInbox.Service)
    const pending = Option.isSome(admission)
      ? (yield* admission.value.list(sessionID)).find(
          (item) =>
            item.type === "synthetic" &&
            item.payload.metadata?.jobID === jobID &&
            (item.payload.metadata.source === "shell" || item.payload.metadata.source === "codemode"),
        )
      : undefined
    const notificationID = background?.notificationID ?? pending?.id
    if (!notificationID) return yield* effect
    const receipt: Receipt = { notificationID }
    return yield* locks.withLock(notificationID)(
      effect.pipe(
        Effect.provideService(Current, receipt),
        Effect.ensuring(
          Effect.suspend(() => (receipt.published ? jobs.completeBackground(notificationID) : Effect.void)),
        ),
      ),
    )
  })

export const deliver = <A, E, R>(jobs: Job.Interface, id: SessionMessage.ID, effect: Effect.Effect<A, E, R>) =>
  locks.withLock(id)(
    Effect.gen(function* () {
      // Re-read inside the fence: recovery and live observers may hold stale snapshots.
      if (!(yield* jobs.pendingBackground).some((job) => job.notificationID === id)) return
      return yield* effect
    }).pipe(Effect.uninterruptible),
  )

export const make = Effect.fnUntraced(function* () {
  const jobs = yield* Job.Service
  const inbox = yield* SessionInbox.Service
  const bus = yield* Bus.Service
  const db = (yield* Database.Service).db

  const result = Effect.fn("BackgroundNotification.result")(function* (
    sessionID: SessionSchema.ID,
    jobID: string,
    timeout: number,
  ) {
    const background = (yield* jobs.pendingBackground).find(
      (job) =>
        job.id === jobID &&
        (job.recovery.kind === "shell" || job.recovery.kind === "codemode") &&
        job.recovery.sessionID === sessionID,
    )
    const pending = (yield* list(sessionID)).find((item) => item.jobID === jobID)
    const delivered = yield* db
      .select({ text: sql<string>`json_extract(${SessionMessageTable.data}, '$.text')` })
      .from(SessionMessageTable)
      .where(
        and(
          eq(SessionMessageTable.session_id, sessionID),
          eq(SessionMessageTable.type, "synthetic"),
          sql`json_extract(${SessionMessageTable.data}, '$.metadata.jobID') = ${jobID}`,
          sql`json_extract(${SessionMessageTable.data}, '$.metadata.source') in ('shell', 'codemode')`,
        ),
      )
      .orderBy(desc(SessionMessageTable.seq))
      .limit(1)
      .get()
      .pipe(Effect.orDie)
    if (delivered) return { status: "already_delivered" as const, jobID, output: delivered.text }
    if (!background && !pending) return { status: "unavailable" as const, jobID }
    const info = background ? (yield* jobs.wait({ id: jobID, timeout })).info : undefined
    const state = info?.status ?? background?.status ?? pending?.state
    if (state === "running") return { status: "running" as const, jobID }
    const notificationID = background?.notificationID ?? pending?.notificationID
    const receipt = yield* Current
    const output = info?.output ?? info?.error ?? background?.output ?? background?.error ?? pending?.text ?? state
    // A registry caller outside a Session step can observe, but cannot promise durable
    // tool-result delivery. Only the runner's guarded publication consumes the outbox.
    if (!receipt || receipt.notificationID !== notificationID)
      return { status: "observed" as const, jobID, state, output }
    // The result, pending-notice cancellation and outbox removal commit together.
    // Until publication succeeds the native notifier still owns recovery.
    receipt.publish = (data) =>
      Effect.gen(function* () {
        const notice = (yield* list(sessionID)).find((item) => item.notificationID === receipt.notificationID)
        // Keep the outbox deletion declarative: arbitrary commit callbacks must never be replayed.
        const options = { sqlCommit: [sql`DELETE FROM ${JobTable} WHERE ${JobTable.notification_id} = ${receipt.notificationID}`] }
        if (!notice) {
          yield* bus.publish(SessionEvent.Tool.Success, data, options)
          return
        }
        yield* bus.publishAll([
          [SessionEvent.InboxCancelled, { sessionID, inboxID: notice.notificationID }],
          [SessionEvent.Tool.Success, data, options],
        ])
      })
    return { status: "consumed" as const, jobID, state, output }
  })

  const list = Effect.fn("BackgroundNotification.list")(function* (sessionID: SessionSchema.ID) {
    const pending = yield* inbox.list(sessionID)
    return pending.flatMap((item) => {
      if (item.type !== "synthetic") return []
      const metadata = item.payload.metadata
      if (metadata?.source !== "shell" && metadata?.source !== "codemode") return []
      if (typeof metadata.jobID !== "string") return []
      if (metadata.state !== "completed" && metadata.state !== "error" && metadata.state !== "cancelled") return []
      return [
        {
          notificationID: item.id,
          jobID: metadata.jobID,
          kind: metadata.source,
          state: metadata.state,
          text: item.payload.text,
        },
      ]
    })
  })

  return { result }
})
