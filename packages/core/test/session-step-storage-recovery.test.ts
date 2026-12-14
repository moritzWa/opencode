import { expect } from "bun:test"
import { ai, StreamEvent } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { StorageRecovery } from "@opencode/core/database/storage-recovery"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { EventTable } from "@opencode/core/event/sql"
import { Flag } from "@opencode/core/flag"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStep } from "@opencode/core/session/runner/step"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionHistory } from "@opencode/core/session/history"
import { Snapshot } from "@opencode/core/snapshot"
import { ToolOutput } from "@opencode/core/tool-output"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { and, eq, sql } from "drizzle-orm"
import { Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { TestDatabase } from "./lib/database"
import { testEffect } from "./lib/effect"
import { languageModel } from "../../ai/test/lib/model"

// The provider is explicitly scripted; SessionStep, Bus, projection, SQLite and the tool's receipt write are real.
const it = testEffect(Layer.mergeAll(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node, ToolOutput.node]), [
    TestDatabase.replacement,
    Bus.node.replace(Bus.configured({ persist: true })),
  ]),
  TestLLM.layer(),
  Snapshot.noopLayer,
  Flag.testLayer([new Document({ type: "document", info: new Info({
    experimental: new ConfigExperimental.Info({ storage_recovery: true, part_rows: true }),
  }) })]),
))

for (const mode of ["repair", "expire", "cancel"] as const) {
  it.effect(`one actual tool receipt survives result FULL with ${mode}, without provider or tool replay`, () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const llm = yield* TestLLM.Test
      const steps = yield* SessionStep.make
      const sessionID = Session.ID.create()
      const assistantMessageID = SessionMessage.ID.create()
      yield* db.insert(ProjectTable).values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] }).run()
      yield* db.insert(SessionTable).values({ id: sessionID, project_id: Project.ID.global, slug: "full", directory: "/project", version: "test" }).run()
      yield* db.run(sql`CREATE TABLE tool_receipts (id TEXT)`).pipe(Effect.orDie)
      const model = SessionRunnerModel.resolved(languageModel({
        id: "test-model", provider: "test",
        api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
      }), { capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 100_000, output: 1_000 }, cost: [] })
      yield* llm.push(TestLLM.complete({ reason: "stop", usage: {} },
        StreamEvent.toolCall({ id: "call-once", name: "sideeffect", input: {} })))
      const blocked = Deferred.makeUnsafe<void>()
      const signals: boolean[] = []
      let executions = 0
      let providerRetries = 0
      const run = yield* steps.attempt({
        isLocationClosed: () => false, sessionID, assistantMessageID, agent: Agent.defaultID, model,
        prepared: {
          request: ai.request({ model: model.model, prompt: "Execute exactly once" }),
          options: {}, retry: () => Effect.void,
          executeTool: () => Effect.gen(function* () {
            executions++
            // This is outside result persistence: rolling back Tool.Success cannot undo the actual sideeffect.
            yield* db.run(sql`INSERT INTO tool_receipts VALUES ('receipt-once')`).pipe(Effect.orDie)
            yield* db.run(sql`PRAGMA max_page_count = 1`).pipe(Effect.orDie)
            return { content: [{ type: "text" as const, text: "result".repeat(10_000) }] }
          }),
        },
        retry: () => Effect.sync(() => { providerRetries++; return { retry: false as const } }),
        recoverContinuation: false, recoverOverflow: Effect.succeed(false), recoverSignature: Effect.succeed(false),
      }).pipe(
        Effect.provideService(StorageRecovery.Waiting, (waiting) => {
          signals.push(waiting)
          if (waiting) Deferred.doneUnsafe(blocked, Exit.void)
        }),
        Effect.exit, Effect.forkChild({ startImmediately: true }),
      )
      yield* Deferred.await(blocked)
      expect(yield* db.all(sql`SELECT id FROM tool_receipts`)).toEqual([{ id: "receipt-once" }])
      expect(yield* llm.requests()).toHaveLength(1)
      const pending = yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, assistantMessageID)).get()
      const before = pending ? yield* SessionHistory.withParts(db, [pending]) : []
      expect(before[0]?.data).toMatchObject({ content: [{ type: "tool", state: { status: "running" } }] })
      if (mode === "repair") {
        yield* db.run(sql`PRAGMA max_page_count = 1073741823`).pipe(Effect.orDie)
        yield* TestClock.adjust(1_000)
      }
      if (mode === "expire") yield* TestClock.adjust(60_000)
      if (mode === "cancel") yield* Fiber.interrupt(run)
      const exit = mode === "cancel" ? undefined : yield* Fiber.join(run)
      expect(executions).toBe(1)
      expect(providerRetries).toBe(0)
      expect(yield* llm.requests()).toHaveLength(1)
      expect(signals).toEqual([true, false])
      if (mode === "repair") {
        expect(exit).toEqual(Exit.succeed(SessionStep.Outcome.Completed({ needsContinuation: true })))
        expect(yield* db.select().from(EventTable).where(and(
          eq(EventTable.aggregate_id, sessionID), eq(EventTable.type, "session.tool.success.2"),
        )).all()).toHaveLength(1)
      } else {
        if (exit && Exit.isFailure(exit)) expect(exit.cause).toMatchObject({ reasons: [{ error: { error: { type: "tool.result-uncertain" } } }] })
        yield* db.run(sql`PRAGMA max_page_count = 1073741823`).pipe(Effect.orDie)
        yield* TestClock.adjust(60_000)
        expect(yield* db.select().from(EventTable).where(and(
          eq(EventTable.aggregate_id, sessionID), eq(EventTable.type, "session.tool.success.2"),
        )).all()).toEqual([])
        expect(executions).toBe(1)
      }
    }),
  )
}
