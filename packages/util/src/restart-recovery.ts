export * as RestartRecovery from "./restart-recovery.js"

import { Effect, FileSystem, Schema } from "effect"
import path from "node:path"
import { createHash } from "node:crypto"

export const Scope = Schema.Struct({
  version: Schema.Literal(1),
  id: Schema.String.check(Schema.isMinLength(1)),
  sessions: Schema.Array(Schema.String.check(Schema.isStartingWith("ses_"))),
})
export const Ledger = Schema.Struct({
  scope: Scope,
  sourcePID: Schema.Int,
  sourceID: Schema.optional(Schema.String),
  sourceURL: Schema.optional(Schema.String),
  serviceFile: Schema.String,
  losses: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
  claims: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  complete: Schema.Boolean,
})
export type Ledger = typeof Ledger.Type

export const filename = (state: string) => path.join(state, "restart-recovery.json")
export const noticeID = (id: string, sessionID: string) =>
  `msg_restart_${createHash("sha256")
    .update(JSON.stringify([id, sessionID]))
    .digest("hex")}`

export const read = Effect.fn("RestartRecovery.read")(function* (state: string) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(filename(state)))) return undefined
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Ledger))(yield* fs.readFileString(filename(state)))
})

/** Replace atomically before acknowledging any lost job or stopping its owner. */
export const write = Effect.fn("RestartRecovery.write")(function* (state: string, ledger: Ledger) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(state, { recursive: true })
  const temporary = `${filename(state)}.${crypto.randomUUID()}.tmp`
  yield* fs.writeFileString(temporary, JSON.stringify(ledger), { mode: 0o600, flag: "wx" })
  yield* fs.rename(temporary, filename(state)).pipe(Effect.ensuring(fs.remove(temporary).pipe(Effect.ignore)))
})

export function text(losses: Readonly<Record<string, string>>) {
  return `Continue. The server restarted and these background jobs could not resume: ${Object.values(losses).join("; ")}. Check their results and external status before restarting anything. Do not repeat completed sends, purchases or other external actions.`
}
