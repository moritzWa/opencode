export * as RestartRecovery from "./restart-recovery.js"

import { Context, Effect, FileSystem, Schema } from "effect"
import { Flock } from "./flock.js"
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
  createdAt: Schema.optional(Schema.Number),
  owner: Schema.optional(Schema.Struct({ id: Schema.String, pid: Schema.Int })),
  complete: Schema.Boolean,
})
export type Ledger = typeof Ledger.Type

export type Target = { readonly file: string; readonly id: string; readonly pid: number }
export const Current = Context.Reference<Target | undefined>("@opencode/RestartRecovery/Current", {
  defaultValue: () => undefined,
})
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const directory = (state: string, serviceFile: string) =>
  path.join(state, "restart-recovery", hash(path.resolve(serviceFile)))
export const filename = (state: string, serviceFile: string, id: string) =>
  path.join(directory(state, serviceFile), `${hash(id)}.json`)
export const lock = (state: string, file: string) =>
  Effect.acquireRelease(
    Effect.tryPromise((signal) =>
      Flock.acquire(`restart-${hash(path.resolve(file))}`, { dir: path.join(state, "restart-locks"), signal }),
    ),
    (lease) => Effect.promise(() => lease.release()),
  )
export const noticeID = (id: string, sessionID: string) =>
  `msg_restart_${createHash("sha256")
    .update(JSON.stringify([id, sessionID]))
    .digest("hex")}`

export const read = Effect.fn("RestartRecovery.read")(function* (state: string, serviceFile: string, id: string) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(filename(state, serviceFile, id)))) return undefined
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Ledger))(
    yield* fs.readFileString(filename(state, serviceFile, id)),
  )
})

const alive = (pid: number) =>
  Effect.try(() => {
    process.kill(pid, 0)
    return true
  }).pipe(Effect.orElseSucceed(() => false))

/** Only the elected successor of this exact registration may claim its retired source's operation. */
export const claim = Effect.fn("RestartRecovery.claim")(function* (state: string, target: Target) {
  const fs = yield* FileSystem.FileSystem
  yield* lock(state, target.file)
  const registration = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({ id: Schema.String, pid: Schema.Int, url: Schema.String })),
  )(yield* fs.readFileString(target.file))
  if (target.pid !== process.pid || registration.id !== target.id || registration.pid !== target.pid) return undefined
  if (!(yield* fs.exists(directory(state, target.file)))) return undefined
  const records = yield* Effect.forEach(
    (yield* fs.readDirectory(directory(state, target.file))).filter((name) => name.endsWith(".json")),
    (name) =>
      fs
        .readFileString(path.join(directory(state, target.file), name))
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Ledger)))),
  )
  for (const ledger of records.toSorted((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))) {
    if (
      path.resolve(ledger.serviceFile) !== path.resolve(target.file) ||
      ledger.sourceURL !== registration.url ||
      ledger.sourceID === target.id
    )
      continue
    if (ledger.sourcePID !== target.pid && (yield* alive(ledger.sourcePID))) continue
    if (
      ledger.owner &&
      ledger.owner.id !== target.id &&
      ledger.owner.pid !== target.pid &&
      (yield* alive(ledger.owner.pid))
    )
      continue
    const claimed = { ...ledger, owner: { id: target.id, pid: target.pid } }
    yield* write(state, claimed)
    return claimed
  }
}, Effect.scoped)

/** Replace atomically before acknowledging any lost job or stopping its owner. */
export const write = Effect.fn("RestartRecovery.write")(function* (state: string, ledger: Ledger) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(directory(state, ledger.serviceFile), { recursive: true, mode: 0o700 })
  const file = filename(state, ledger.serviceFile, ledger.scope.id)
  const temporary = `${file}.${crypto.randomUUID()}.tmp`
  yield* fs.writeFileString(temporary, JSON.stringify(ledger), { mode: 0o600, flag: "wx" })
  yield* fs.rename(temporary, file).pipe(Effect.ensuring(fs.remove(temporary).pipe(Effect.ignore)))
})

export function text(losses: Readonly<Record<string, string>>) {
  return `Continue. The server restarted and these background jobs could not resume: ${Object.values(losses).join("; ")}. Check their results and external status before restarting anything. Do not repeat completed sends, purchases or other external actions.`
}
