import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createData, type CreateDataInput } from "../src/solid"
import { OpenCode, type OpenCodeEvent } from "../src/promise"

const sessionID = "ses_revert"

const user = (id: string, created: number) => ({ id, type: "user", text: id, time: { created } })

function fixture(fetch: (request: Request) => Promise<Response>) {
  const listeners = new Set<Parameters<CreateDataInput["event"]["listen"]>[0]>()
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: (input, init) => fetch(input instanceof Request ? input : new Request(input, init)),
  })
  return createRoot((dispose) => ({
    data: createData({
      api: () => api,
      directory: "/project",
      event: {
        on: () => () => {},
        listen(handler) {
          listeners.add(handler)
          return () => listeners.delete(handler)
        },
      },
    }),
    emit: (event: OpenCodeEvent) => listeners.forEach((listener) => listener({ name: event.type, details: event })),
    dispose,
  }))
}

test("a committed revert cuts the transcript at the boundary even when message IDs do not sort in order", async () => {
  // Peer messages carry random IDs, so a later message can sort above the revert boundary.
  const transcript = [
    user("msg_244a0001", 1),
    user("msg_b88990bf3844", 2),
    user("msg_244a0003", 3),
    user("msg_247d0004", 4),
    user("msg_247d0005", 5),
  ]
  const setup = fixture(async () => Response.json({ data: transcript.toReversed(), cursor: {} }))
  try {
    await setup.data.session.message.sync(sessionID)
    setup.emit({
      id: "evt_committed",
      type: "session.revert.committed",
      created: 6,
      durable: { aggregateID: sessionID, seq: 6, version: 1 },
      data: { sessionID, to: "msg_247d0004" },
    } as OpenCodeEvent)
    expect(setup.data.session.message.list(sessionID).map((item) => item.id)).toEqual([
      "msg_244a0001",
      "msg_b88990bf3844",
      "msg_244a0003",
    ])
  } finally {
    setup.dispose()
  }
})

test("a committed revert re-reads the transcript when the boundary is not loaded", async () => {
  const requests: string[] = []
  const setup = fixture(async (request) => {
    const url = new URL(request.url)
    requests.push(url.pathname)
    if (url.pathname.endsWith("/inbox")) return Response.json({ data: [] })
    return Response.json({ data: [user("msg_244a0001", 1)], cursor: {} })
  })
  try {
    await setup.data.session.message.sync(sessionID)
    requests.length = 0
    setup.emit({
      id: "evt_committed",
      type: "session.revert.committed",
      created: 6,
      durable: { aggregateID: sessionID, seq: 6, version: 1 },
      data: { sessionID, to: "msg_missing" },
    } as OpenCodeEvent)
    await Bun.sleep(20)
    expect(requests).toEqual([`/api/session/${sessionID}/message`])
  } finally {
    setup.dispose()
  }
})

test("a committed revert drops pending prompts by position, not by ID order", () => {
  const setup = fixture(async () => Response.json({ data: [], cursor: {} }))
  try {
    ;["msg_001", "msg_b88990bf3844", "msg_003", "msg_004"].forEach((inboxID, seq) =>
      setup.emit({
        id: `evt_enqueued_${seq}`,
        type: "session.inbox.enqueued",
        created: seq,
        durable: { aggregateID: sessionID, seq, version: 1 },
        data: { sessionID, inboxID, item: { type: "user", delivery: "steer", payload: { text: inboxID } } },
      } as OpenCodeEvent),
    )
    setup.emit({
      id: "evt_committed",
      type: "session.revert.committed",
      created: 9,
      durable: { aggregateID: sessionID, seq: 9, version: 1 },
      data: { sessionID, to: "msg_003" },
    } as OpenCodeEvent)
    expect(setup.data.session.pending.list(sessionID).map((item) => item.id)).toEqual(["msg_001", "msg_b88990bf3844"])
  } finally {
    setup.dispose()
  }
})
