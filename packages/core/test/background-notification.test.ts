import { describe, expect } from "bun:test"
import { Deferred, Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Project } from "@opencode/schema/project"
import { Bus } from "../src/bus.js"
import { Database } from "../src/database/database.js"
import { Job } from "../src/job.js"
import { AppNodeBuilder } from "../src/effect/app-node-builder.js"
import { Tool } from "../src/tool.js"
import { BackgroundResultTool } from "../src/tool/plugin/background-result.js"
import { ProjectTable } from "../src/project/sql.js"
import { AbsolutePath } from "../src/schema.js"
import { BackgroundNotification } from "../src/session/background-notification.js"
import { SessionEvent } from "../src/session/event.js"
import { SessionInbox } from "../src/session/inbox.js"
import { SessionMessage } from "../src/session/message.js"
import { SessionProjector } from "../src/session/projector.js"
import { SessionSchema } from "../src/session/schema.js"
import { SessionStore } from "../src/session/store.js"
import { SessionTable } from "../src/session/sql.js"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolDefinitions, toolIdentity, toolNodeReplacements } from "./lib/tool"

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([Database.node, Bus.node, Job.node, SessionProjector.node, SessionInbox.node, SessionStore.node]),
    { replacements: [Bus.node.replace(Bus.configured({ persist: true }))] },
  ),
)
const sessionID = SessionSchema.ID.make("ses_background_owner")
const otherID = SessionSchema.ID.make("ses_background_other")
const toolIt = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Tool.node,
      Database.node,
      Bus.node,
      Job.node,
      SessionProjector.node,
      SessionInbox.node,
      SessionStore.node,
    ]),
    [...toolNodeReplacements(), Bus.node.replace(Bus.configured({ persist: true }))],
  ),
)

const setup = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .run()
  yield* db
    .insert(SessionTable)
    .values(
      [sessionID, otherID].map((id) => ({
        id,
        project_id: Project.ID.global,
        slug: "test",
        directory: "/project",
        title: "test",
        version: "test",
      })),
    )
    .run()
  const jobs = yield* Job.Service
  const inbox = yield* SessionInbox.Service
  const bus = yield* Bus.Service
  const wakes: SessionSchema.ID[] = []
  const synthetic = Effect.fnUntraced(function* (input: {
    id: SessionMessage.ID
    sessionID: SessionSchema.ID
    text: string
    metadata: Record<string, unknown>
  }) {
    yield* inbox.admit({
      id: input.id,
      sessionID: input.sessionID,
      item: { type: "synthetic", delivery: "steer", payload: SessionInbox.SyntheticPayload.make(input) },
    })
    wakes.push(input.sessionID)
  })
  const notifications = yield* BackgroundNotification.make()
  const start = Effect.fnUntraced(function* (kind: "shell" | "codemode" = "shell", id = "job_background") {
    const done = yield* Deferred.make<string, Error>()
    const job = yield* jobs.start({
      id,
      type: kind,
      background: true,
      recovery:
        kind === "shell"
          ? { kind, sessionID, shellID: "sh_background", command: "example" }
          : { kind, sessionID, jobID: id },
      run: Deferred.await(done),
    })
    if (!job.notificationID) return yield* Effect.die("missing notification ID")
    const notificationID = job.notificationID
    const admit = Effect.gen(function* () {
      const result = (yield* jobs.wait({ id })).info
      yield* synthetic({
        id: notificationID,
        sessionID,
        text: result?.output ?? result?.error ?? "done",
        metadata: { source: kind, jobID: id, state: result?.status ?? "completed", exit: 1 },
      })
    })
    const report = BackgroundNotification.deliver(
      jobs,
      notificationID,
      admit.pipe(Effect.andThen(jobs.completeBackground(notificationID))),
    )
    const finish = Deferred.succeed(done, "terminal output").pipe(Effect.andThen(jobs.wait({ id })))
    return { id, notificationID, done, finish, report, admit }
  })
  return { jobs, inbox, bus, notifications, start, wakes }
})

describe("atomic background result", () => {
  it.live("shell lifecycle completion does not erase a nonzero exit from its terminal output", () =>
    Effect.gen(function* () {
      const test = yield* setup
      const job = yield* test.start("shell")
      const output = "command failed\n\nExit code: 7"
      yield* Deferred.succeed(job.done, output)
      yield* test.jobs.wait({ id: job.id })
      expect(yield* test.notifications.result(sessionID, job.id, 0)).toEqual({
        status: "observed",
        jobID: job.id,
        state: "completed",
        output,
      })
    }),
  )
  toolIt.live("the native result tool observes honestly outside a durable Session publication", () =>
    Effect.gen(function* () {
      const test = yield* setup
      yield* registerToolPlugin(BackgroundResultTool.Plugin)
      const registry = yield* Tool.Service
      const definition = (yield* toolDefinitions(registry)).find((item) => item.name === "background_result")
      expect(definition?.inputSchema).toHaveProperty("properties.jobID.type", "string")
      expect(definition?.inputSchema).not.toHaveProperty("properties.sessionID")
      const job = yield* test.start()
      yield* job.finish
      const result = yield* executeTool(registry, {
        sessionID,
        ...toolIdentity,
        call: { type: "tool-call", id: "call-result", name: "background_result", input: { jobID: job.id } },
      })
      expect(result.status).toBe("completed")
      expect(result.content).toMatchObject([{ type: "text", text: expect.stringContaining("observed") }])
      expect(yield* test.jobs.pendingBackground).toHaveLength(1)
      yield* job.report
      expect(yield* test.inbox.list(sessionID)).toHaveLength(1)
    }),
  )

  it.live("a native wait timeout preserves the job and its later failure", () =>
    Effect.gen(function* () {
      const test = yield* setup
      const job = yield* test.start("codemode")
      expect(
        yield* BackgroundNotification.guard(
          sessionID,
          { name: "background_result", input: { jobID: job.id } },
          test.notifications.result(sessionID, job.id, 0),
        ),
      ).toEqual({ status: "running", jobID: job.id })
      expect(yield* test.jobs.pendingBackground).toHaveLength(1)
      yield* Deferred.fail(job.done, new Error("late failure"))
      yield* test.jobs.wait({ id: job.id })
      yield* job.report
      expect(yield* test.inbox.list(sessionID)).toMatchObject([
        { payload: { text: "late failure", metadata: { state: "error" } } },
      ])
    }),
  )

  it.live("foreign jobs and unknown IDs cannot expose or consume results", () =>
    Effect.gen(function* () {
      const test = yield* setup
      const job = yield* test.start()
      yield* job.finish
      expect(yield* test.notifications.result(otherID, job.id, 0)).toEqual({ status: "unavailable", jobID: job.id })
      expect(yield* test.notifications.result(sessionID, "unknown", 0)).toEqual({
        status: "unavailable",
        jobID: "unknown",
      })
      expect(yield* test.jobs.pendingBackground).toHaveLength(1)
      yield* job.report
      expect(yield* test.notifications.result(otherID, job.id, 0)).toEqual({ status: "unavailable", jobID: job.id })
    }),
  )

  it.live("already promoted results return their known text without claiming recall", () =>
    Effect.gen(function* () {
      const test = yield* setup
      const job = yield* test.start()
      yield* job.finish
      yield* job.report
      yield* test.bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: job.notificationID })
      expect(yield* test.notifications.result(sessionID, job.id, 0)).toEqual({
        status: "already_delivered",
        jobID: job.id,
        output: "terminal output",
      })
    }),
  )

  it.live("terminal errors remain exact observed results until durable tool publication", () =>
    Effect.gen(function* () {
      const test = yield* setup
      const job = yield* test.start("codemode")
      yield* Deferred.fail(job.done, new Error("terminal failure"))
      yield* test.jobs.wait({ id: job.id })
      expect(yield* test.notifications.result(sessionID, job.id, 0)).toEqual({
        status: "observed",
        jobID: job.id,
        state: "error",
        output: "terminal failure",
      })
      expect(yield* test.jobs.pendingBackground).toHaveLength(1)
    }),
  )

  it.live("returning from execution without publishing Tool.Success retains recovery", () =>
    Effect.gen(function* () {
      const test = yield* setup
      const job = yield* test.start()
      yield* job.finish
      const result = yield* BackgroundNotification.guard(
        sessionID,
        { name: "background_result", input: { jobID: job.id } },
        test.notifications.result(sessionID, job.id, 0),
      )
      expect(result.status).toBe("consumed")
      expect(yield* test.jobs.pendingBackground).toHaveLength(1)
      yield* job.report
      expect(test.wakes).toEqual([sessionID])
    }),
  )

  it.live("a failed admission retains the durable result for retry", () =>
    Effect.gen(function* () {
      const test = yield* setup
      const job = yield* test.start("codemode")
      yield* job.finish
      yield* BackgroundNotification.deliver(test.jobs, job.notificationID, Effect.fail("admission failed")).pipe(
        Effect.ignore,
      )
      expect(yield* test.jobs.pendingBackground).toHaveLength(1)
      yield* job.report
      expect(yield* test.inbox.list(sessionID)).toHaveLength(1)
    }),
  )
})
