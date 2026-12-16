import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { directory, json, worktree } from "./fixture/tui-client"

test.each(["off", "on", "8h", "reset", "new session", "waiting", "narrow", "completed"])(
  "/discount handles %s without sending the command to the model",
  async (mode) => {
    const busy = mode === "waiting" || mode === "narrow"
    const home = mode === "new session"
    const location = { directory, project: { id: "proj_test", directory: worktree, canonical: worktree } }
    const key = "openai.backgroundCompletionWindow"
    let session = {
      id: "ses_discount",
      title: "Demo session",
      projectID: "proj_test",
      location: { directory },
      agent: "build",
      model: { providerID: "openai", id: "gpt-6.1-terra" },
      metadata: { keep: true, [key]: "2h" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 0, updated: 0 },
    }
    const started = Date.now() - 3_723_000
    const prompt = { type: "user", id: "msg_ask", text: "Hello", time: { created: started } }
    const updates: unknown[] = []
    const prompts: string[] = []
    await using setup = await createAppFixture({
      width: mode === "narrow" ? 42 : 100,
      args: home ? {} : { sessionID: session.id },
      config: { animations: false, tabs: { mode: "off" } },
      fetch: async (url, request) => {
        if (busy && url.pathname === "/api/session/active") return json({ data: { [session.id]: { type: "running" } } })
        if (busy && url.pathname.endsWith("/message"))
          return json({
            data: [
              {
                type: "assistant",
                id: "msg_wait",
                agent: "build",
                model: session.model,
                time: { created: started + 200 },
                content: [],
              },
              prompt,
            ],
            cursor: {},
          })
        if (mode === "completed" && url.pathname.endsWith("/message"))
          return json({
            data: [
              {
                type: "assistant",
                id: "msg_reply",
                agent: "build",
                model: session.model,
                finish: "stop",
                native: { backgroundCompletionWindow: "8h" },
                time: { created: started + 200, firstToken: started + 3_721_000, completed: started + 3_722_000 },
                content: [{ type: "text", text: "Hello there" }],
              },
              prompt,
            ],
            cursor: {},
          })
        if (url.pathname === "/api/location") return json(location)
        if (url.pathname === "/api/session" && request.method === "POST") {
          const input = await request.json()
          updates.push(input)
          session = { ...session, ...input }
          return json({ data: session })
        }
        if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
        if (url.pathname === "/api/session/" + session.id && request.method === "PATCH") {
          updates.push(await request.json())
          return new Response(null, { status: 204 })
        }
        if (url.pathname === "/api/session/" + session.id) return json({ data: session })
        if (url.pathname.endsWith("/prompt")) {
          prompts.push(await request.text())
          return json({ data: {} })
        }
        if (url.pathname.endsWith("/message") || url.pathname.endsWith("/inbox")) return json({ data: [], cursor: {} })
        if (url.pathname === "/api/agent")
          return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
        if (url.pathname === "/api/model")
          return json({
            location,
            data: [
              {
                id: "gpt-6.1-terra",
                providerID: "openai",
                name: "GPT-6.1 Terra",
                settings: { backgroundCompletionWindow: "8h" },
                variants: [],
              },
            ],
          })
        if (url.pathname === "/api/provider") return json({ location, data: [{ id: "openai", name: "OpenAI" }] })
        return undefined
      },
    })
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("Terra"))
    if (mode === "completed") {
      await setup.waitForFrame((frame) => frame.includes("Waited"), { maxPasses: 120 })
      expect(setup.captureCharFrame()).toContain("GPT-6.1 Terra · Waited 1h 2m 1s")
      return
    }
    if (mode === "narrow") {
      await setup.waitForFrame((frame) => /Waiting 1h 2m \d+s/.test(frame), { maxPasses: 120 })
      expect(setup.captureCharFrame()).toMatch(/Terra \((Discounted-|Disc-)2h\)/)
      return
    }
    if (mode === "waiting") {
      const timer = /Waiting for discounted response · 2h · 1h 2m (\d+)s/
      await setup.waitForFrame((frame) => timer.test(frame), { maxPasses: 120 })
      const initial = setup.captureCharFrame().match(timer)
      expect(initial).toBeTruthy()
      await Bun.sleep(1100)
      await setup.renderOnce()
      expect(Number(setup.captureCharFrame().match(timer)?.[1])).toBeGreaterThan(Number(initial?.[1]))
      expect(setup.captureCharFrame()).toContain("GPT-6.1 Terra (Discounted-2h) OpenAI")
      setup.events.emit({
        id: "evt_off",
        created: 1,
        type: "session.metadata.updated",
        durable: { aggregateID: session.id, seq: 1, version: 1 },
        data: { sessionID: session.id, metadata: { [key]: false } },
      })
      await setup.waitForFrame((frame) => frame.includes("GPT-6.1 Terra OpenAI"))
      expect(setup.captureCharFrame()).toContain("Waiting for discounted response")
      setup.events.emit({
        id: "evt_done",
        created: 2,
        type: "session.execution.succeeded",
        durable: { aggregateID: session.id, seq: 2, version: 1 },
        data: { sessionID: session.id },
      })
      await setup.waitForFrame((frame) => !frame.includes("Waiting for discounted response"))
      return
    }
    if (home) expect(setup.captureCharFrame()).toContain("GPT-6.1 Terra (Discounted-8h) OpenAI")
    await setup.mockInput.typeText("/discount " + (home ? "off" : mode))
    await setup.renderOnce()
    setup.mockInput.pressEnter()
    if (home) {
      await setup.waitForFrame((frame) => frame.includes("discount override: off"))
      expect(setup.captureCharFrame()).toContain("GPT-6.1 Terra OpenAI")
      expect(updates).toEqual([])
      await setup.mockInput.typeText("Hello")
      await setup.waitForFrame((frame) => frame.includes("Hello"))
      setup.mockInput.pressEnter()
      await setup.waitForFrame(() => updates.length > 0)
      await setup.waitForFrame(() => prompts.length > 0)
      expect(JSON.parse(prompts[0]).text).toBe("Hello")
      expect(updates[0]).toMatchObject({ metadata: { [key]: false } })
      return
    }
    await setup.waitForFrame(() => updates.length > 0 || prompts.length > 0)
    expect(prompts).toEqual([])
    const value = mode === "off" ? false : mode === "on" ? "2h" : mode
    expect(updates).toEqual([{ metadata: mode === "reset" ? { keep: true } : { keep: true, [key]: value } }])
  },
)
