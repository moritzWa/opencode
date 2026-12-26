import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

test("footer uses the selected Astra budget after a Claude turn; switching to Auto preserves other metadata", async () => {
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  const session = {
    id: "ses_budget",
    projectID: "project",
    agent: "build",
    location: { directory },
    title: "Context",
    model: { providerID: "openai", id: "gpt-6.3-astra", variant: "max" },
    metadata: { maxContextSession: "ses_budget", other: true },
    cost: 0,
    time: { created: 0, updated: 2 },
    tokens: { input: 4, output: 307, reasoning: 0, cache: { read: 618834, write: 755 } },
  }
  const last = { providerID: "anthropic", id: "claude-sonnet-5-5" }
  const messages = [
    {
      type: "assistant",
      id: "msg_answer",
      agent: "build",
      model: last,
      time: { created: 1, completed: 2 },
      finish: "stop",
      tokens: session.tokens,
      content: [{ type: "text", text: "Done" }],
    },
    { type: "user", id: "msg_question", time: { created: 0 }, text: "Question" },
  ]
  const updated = Promise.withResolvers<unknown>()
  await using setup = await createAppFixture({
    width: 140,
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider")
        return json({
          location,
          data: [
            { id: "openai", name: "OpenAI" },
            { id: "anthropic", name: "Anthropic" },
          ],
        })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [session.model, last].map((m) => ({
            ...m,
            name: m.id,
            variants: [{ id: "max" }],
            cost: [],
            time: { released: 0 },
            limit: { context: m === last ? 730000 : 872000, output: 128000 },
          })),
        })
      if (url.pathname === "/api/session/" + session.id) {
        if (request.method === "PATCH") {
          updated.resolve(await request.json())
          return new Response(null, { status: 204 })
        }
        return json({ data: session })
      }
      if (url.pathname.endsWith("/message")) return json({ data: messages, cursor: {} })
      if (url.pathname.endsWith("/inbox") || url.pathname.endsWith("/permission")) return json({ data: [] })
      return undefined
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("619.9K / 800.0K · Max"))
  await setup.mockInput.typeText("/context-mode")
  setup.mockInput.pressEnter()
  expect(await updated.promise).toEqual({ metadata: { other: true, maxContextSession: null } })
})
