import { expect, test } from "bun:test"
import { NodeFileSystem } from "@effect/platform-node"
import { Effect } from "effect"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { RestartRecovery } from "../src/restart-recovery.js"

test("only the elected successor claims its exact registration's retired source ledger", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "restart-owner-"))
  try {
    const a = { file: path.join(root, "a.json"), id: "successor-a", pid: process.pid }
    const b = { file: path.join(root, "b.json"), id: "successor-b", pid: process.pid }
    await writeFile(a.file, JSON.stringify({ id: a.id, pid: a.pid, url: "http://127.0.0.1:1111" }))
    await writeFile(b.file, JSON.stringify({ id: b.id, pid: b.pid, url: "http://127.0.0.1:2222" }))
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* RestartRecovery.write(root, {
          scope: { version: 1, id: "same-id", sessions: [] },
          serviceFile: a.file,
          sourceID: "old-a",
          sourcePID: 2147483647,
          sourceURL: "http://127.0.0.1:1111",
          losses: {},
          complete: false,
        })
        expect(yield* RestartRecovery.claim(root, b).pipe(Effect.scoped)).toBeUndefined()
        expect((yield* RestartRecovery.read(root, a.file, "same-id"))?.owner).toBeUndefined()
        expect(yield* RestartRecovery.claim(root, { ...a, id: "wrong-instance" }).pipe(Effect.scoped)).toBeUndefined()
        expect((yield* RestartRecovery.claim(root, a).pipe(Effect.scoped))?.owner).toEqual({ id: a.id, pid: a.pid })
        yield* RestartRecovery.write(root, {
          scope: { version: 1, id: "live-source", sessions: [] },
          serviceFile: b.file,
          sourceID: b.id,
          sourcePID: b.pid,
          sourceURL: "http://127.0.0.1:2222",
          losses: {},
          complete: false,
        })
        expect(yield* RestartRecovery.claim(root, b).pipe(Effect.scoped)).toBeUndefined()
        expect(RestartRecovery.filename(root, a.file, "same-id")).not.toBe(
          RestartRecovery.filename(root, b.file, "same-id"),
        )
      }).pipe(Effect.provide(NodeFileSystem.layer)),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("parallel preparations serialize per registration and retain separate operation ledgers", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "restart-parallel-"))
  const file = path.join(root, "service.json")
  let active = 0
  let maximum = 0
  try {
    await Promise.all(
      ["one", "two"].map((id) =>
        Effect.runPromise(
          Effect.gen(function* () {
            yield* RestartRecovery.lock(root, file)
            active++
            maximum = Math.max(maximum, active)
            yield* Effect.yieldNow
            yield* RestartRecovery.write(root, {
              scope: { version: 1, id, sessions: [] },
              serviceFile: file,
              sourcePID: 2147483647,
              losses: {},
              complete: false,
            })
            active--
          }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
        ),
      ),
    )
    expect(maximum).toBe(1)
    for (const id of ["one", "two"])
      expect(
        (await Effect.runPromise(RestartRecovery.read(root, file, id).pipe(Effect.provide(NodeFileSystem.layer))))
          ?.scope.id,
      ).toBe(id)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
