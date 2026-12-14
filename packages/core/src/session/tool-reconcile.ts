export * as SessionToolReconcile from "./tool-reconcile.js"

import { SessionToolReconcile } from "@opencode/schema/session-tool-reconcile"
import { isRecord } from "@opencode/util/record"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { and, eq } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import { isDeepStrictEqual } from "node:util"
import { Bus } from "../bus.js"
import { CodeModeSnapshotFile } from "../codemode/snapshot-file.js"
import { CodeModeTool } from "../codemode/tool.js"
import { Database } from "../database/database.js"
import { Flag } from "../flag.js"
import { Instance } from "../instance/service.js"
import { Job } from "../job.js"
import { Shell } from "../shell.js"
import { NotFoundError } from "./error.js"
import { SessionEvent } from "./event.js"
import { SessionExecution } from "./execution.js"
import { SessionHistory } from "./history.js"
import { SessionInbox } from "./inbox.js"
import { SessionMessage } from "./message.js"
import { SessionMessageTable } from "./sql.js"
import { SessionStore } from "./store.js"

export class ConflictError extends Schema.TaggedError<ConflictError>()("SessionToolReconcile.ConflictError", {
  message: Schema.String,
}) {}
export class DisabledError extends Schema.TaggedError<DisabledError>()("SessionToolReconcile.DisabledError", {}) {}

/** Only inspect ownership: do not wait, cancel, resume, or execute the tool. Unknown durable formats fail closed. */
export const requireOrphan = Effect.fn("SessionToolReconcile.requireOrphan")(function* (
  request: SessionToolReconcile.Request,
  call: SessionMessage.AssistantTool,
) {
  const shell = Option.getOrUndefined(yield* Effect.serviceOption(Shell.Service))
  if (!shell) return yield* new ConflictError({ message: "The saved Session Location cannot inspect shell ownership; operator reconciliation is unavailable." })
  if (yield* shell.byToolCall(request))
    return yield* new ConflictError({ message: "This call has an authoritative shell owner or retained result; let shell restart reconciliation settle it." })
  if (call.state.status !== "running") return
  const jobs = yield* Job.Service
  if (typeof call.state.metadata.jobID === "string" && (yield* jobs.get(call.state.metadata.jobID)) !== undefined)
    return yield* new ConflictError({ message: "This call names a retained background job or result; let its owner reconcile it." })
  const data = call.state.data
  if (data === undefined) return
  if (call.name !== "execute" || !isRecord(data) || typeof data.runID !== "string")
    return yield* new ConflictError({ message: "This call has opaque durable owner data. Its tool-specific recovery must settle it; operator reconciliation cannot safely prove the owner absent." })
  if (typeof data.failed === "string")
    return yield* new ConflictError({ message: "The Code Mode call already retains its start failure; tool-specific recovery must record that authoritative result." })
  if (CodeModeTool.hasRun(data.runID) || (yield* jobs.get(data.runID)) !== undefined || (yield* CodeModeSnapshotFile.exists(data.runID)))
    return yield* new ConflictError({ message: "This call has a retained Code Mode run, job result, or snapshot; let owner restart reconciliation settle it." })
})

/** The injected probe is the boundary to Location-owned shell and durable-run registries. */
export function make(input: {
  readonly db: Database.Interface["db"]
  readonly bus: Bus.Interface
  readonly execution: Required<Pick<SessionExecution.Interface, "withIdle">>
  readonly orphan: (request: SessionToolReconcile.Request, call: SessionMessage.AssistantTool) => Effect.Effect<void, ConflictError>
}) {
  return Effect.fn("SessionToolReconcile.reconcile")(function* (request: SessionToolReconcile.Request) {
    const attestation = { verified: request.verified, evidence: request.evidence, outcome: request.outcome }
    const inspect = Effect.gen(function* () {
      const row = yield* input.db.select().from(SessionMessageTable).where(and(
        eq(SessionMessageTable.id, request.assistantMessageID),
        eq(SessionMessageTable.session_id, request.sessionID),
      )).get().pipe(Effect.orDie)
      if (!row) return yield* new ConflictError({ message: "No assistant message matches this session and assistantMessageID." })
      const message = yield* SessionHistory.loadMessageRow(input.db, row).pipe(Effect.orDie)
      const calls = message.type === "assistant" ? message.content.filter((part) => part.type === "tool" && part.id === request.callID) : []
      if (calls.length > 1) return yield* new ConflictError({ message: "The assistant contains ambiguous duplicate call IDs; operator reconciliation cannot safely select a call." })
      const call = calls[0]
      if (!call || call.type !== "tool") return yield* new ConflictError({ message: "No tool call matches these IDs." })
      if (call.state.status === "streaming") return yield* new ConflictError({ message: "Streaming input is not an orphaned running tool call." })
      if (call.state.status !== "running") {
        const expected = request.outcome.status === "success"
          ? call.state.status === "completed" && isDeepStrictEqual(call.state.content, [{ type: "text", text: request.outcome.text }])
          : call.state.status === "error" && isDeepStrictEqual(call.state.error, { type: "tool.operator-verified-failure", message: request.outcome.detail }) && call.state.content === undefined
        if (expected && isDeepStrictEqual(call.state.metadata?.operatorReconciliation, attestation)) return { call, settled: true }
        return yield* new ConflictError({ message: "The call already has a different or non-operator terminal result." })
      }
      return { call, settled: false }
    })
    // A completed exact retry is read-only, including when newer Session work is already active.
    if ((yield* SessionInbox.serialized(request.sessionID, inspect)).settled) return
    const result = yield* input.execution.withIdle(request.sessionID, SessionInbox.serialized(request.sessionID, Effect.gen(function* () {
      const current = yield* inspect
      if (current.settled) return
      yield* input.orphan(request, current.call)
      const base = {
        sessionID: request.sessionID, assistantMessageID: request.assistantMessageID, id: request.callID,
        executed: current.call.executed === true,
        ...(current.call.native === undefined ? {} : { native: current.call.native }),
        metadata: current.call.state.status === "running" ? current.call.state.metadata : {},
        operatorReconciliation: attestation,
      }
      // Revert commit and authenticated message edits are not execution admissions. Verify the projected
      // result inside the publication transaction so a concurrently removed/changed call cannot yield a no-op 204.
      // This SQL-only postcondition intentionally disables automatic FULL retry for this operator write.
      const options = { commit: () => Effect.gen(function* () {
        const projected = yield* inspect
        if (!projected.settled || !isDeepStrictEqual(projected.call.state.input, current.call.state.input) || (projected.call.executed === true) !== (current.call.executed === true) || !isDeepStrictEqual(projected.call.native, current.call.native))
          return yield* new ConflictError({ message: "The tool call changed during reconciliation; no operator result was committed." })
      }) }
      // Lock order is coordinator admission -> inbox -> Bus aggregate -> SQLite; never a DB transaction around publish.
      if (request.outcome.status === "success") {
        yield* input.bus.publish(SessionEvent.Tool.Success, { ...base, content: [{ type: "text", text: request.outcome.text }] }, options)
        return
      }
      yield* input.bus.publish(SessionEvent.Tool.Failed, { ...base, error: { type: "tool.operator-verified-failure", message: request.outcome.detail } }, options)
    })))
    if (Option.isNone(result)) return yield* new ConflictError({ message: "The Session is executing or settling. Wait for it to become inactive before reconciling an orphaned call." })
  })
}

/** Resolve flags and owner registries at the persisted Session Location, not the request Location. */
export const service = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const bus = yield* Bus.Service
  const execution = yield* SessionExecution.Service
  const sessions = yield* SessionStore.Service
  const instances = yield* Instance.Service
  const jobs = yield* Job.Service
  const fs = yield* FSUtil.Service
  const global = yield* Global.Service
  return Effect.fn("SessionToolReconcile.operator")(function* (request: SessionToolReconcile.Request) {
    const session = yield* sessions.get(request.sessionID)
    if (!session) return yield* new NotFoundError({ sessionID: request.sessionID })
    const enabled = yield* Flag.enabled("storage_recovery").pipe(instances.provide(session), Effect.catchIf(() => true, () => new ConflictError({ message: "The saved Session Location is unavailable; owner absence cannot be verified." })))
    if (!enabled) return yield* new DisabledError({})
    if (!execution.withIdle) return yield* new ConflictError({ message: "This execution host does not support an idle mutation lease; operator reconciliation is unavailable." })
    return yield* make({ db, bus, execution: { withIdle: execution.withIdle }, orphan: (request, call) => requireOrphan(request, call).pipe(
      instances.provide(session),
      Effect.provideService(Job.Service, jobs),
      Effect.provideService(FSUtil.Service, fs),
      Effect.provideService(Global.Service, global),
      Effect.catchIf((error) => !(error instanceof ConflictError), () => new ConflictError({ message: "The saved Session Location is unavailable; owner absence cannot be verified." })),
    ) })(request)
  })
})
