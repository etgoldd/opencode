import { expect } from "bun:test"
import { Duration, Effect, Fiber, Queue } from "effect"
import { ai, Message } from "../../src/effect.js"
import { openai } from "../../src/providers/openai.js"
import { WebSocketTransport } from "../../src/route/transport/index.js"
import { it } from "../lib/effect.js"
import { dynamicResponse, json, observe, settle, watchSleeps, type Call } from "../lib/http.js"
import { generateResponse } from "../lib/response.js"
import { sseEvents } from "../lib/sse.js"

const run = (window: "2h" | "8h", calls: Call[], replies: unknown[], modelID = "gpt-6.1-terra") =>
  generateResponse(
    ai.request({
      model: openai({
        apiKey: "fake",
        baseURL: "https://api.openai.test/v1",
        queryParams: { project: "test" },
        backgroundCompletionWindow: window,
        serviceTier: "priority",
        streamOptions: { includeObfuscation: true },
      }).model(modelID),
      prompt: "Hello",
      affinity: "session_1",
    }),
    { webSocket: WebSocketTransport.makeDirect({ open: () => Effect.die("Unexpected WebSocket") }) },
  ).pipe(
    Effect.provide(
      dynamicResponse((input) =>
        Effect.gen(function* () {
          yield* observe(calls, input)
          const reply = replies.shift()
          if (reply === 400)
            return json(
              input,
              { error: { type: "invalid_request_error", message: "Unsupported completion window" } },
              { status: 400 },
            )
          if (reply === 503) return json(input, { error: { message: "Unavailable" } }, { status: 503 })
          return json(input, reply ?? {})
        }),
      ),
    ),
  )

const queued = { id: "resp_1", status: "queued" }
const message = { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "Hello!" }] }

it.effect("polls discounted jobs and returns the text and usage", () =>
  Effect.gen(function* () {
    const calls: Call[] = []
    const result = yield* settle(
      run("2h", calls, [
        queued,
        { ...queued, status: "in_progress" },
        {
          ...queued,
          status: "completed",
          output: [message],
          usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
        },
      ]),
      30,
    )
    expect(result.text).toBe("Hello!")
    expect(result.events.find((event) => event.type === "finish")?.native?.openai).toMatchObject({
      backgroundCompletionWindow: "2h",
    })
    expect(result.usage?.outputTokens).toBe(2)
    const url = "https://api.openai.test/v1/responses"
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["POST", url + "?project=test"],
      ["GET", url + "/resp_1?project=test"],
      ["GET", url + "/resp_1?project=test"],
    ])
    for (const call of calls) expect(call.headers.get("authorization")).toBe("Bearer fake")
    const body = JSON.parse(calls[0].body)
    expect(body).toMatchObject({
      background: true,
      background_options: { completion_window: "2h", continuation_id: "session_1" },
      store: false,
      include: ["reasoning.encrypted_content"],
      stream: false,
      service_tier: "default",
    })
    expect(body.stream_options).toBeUndefined()
  }),
)

it.effect("returns tool calls from an immediately completed 8h job", () =>
  Effect.gen(function* () {
    const calls: Call[] = []
    const result = yield* run("8h", calls, [
      {
        ...queued,
        status: "completed",
        output: [{ id: "fc_1", type: "function_call", name: "lookup", arguments: "{}", call_id: "call_1" }],
      },
    ])
    expect(result.toolCalls).toHaveLength(1)
    expect(calls).toHaveLength(1)
    expect(JSON.parse(calls[0].body).background_options.completion_window).toBe("8h")
  }),
)

it.effect("cancels a queued job on interruption", () =>
  Effect.gen(function* () {
    const calls: Call[] = []
    const watched = yield* watchSleeps(run("2h", calls, [queued]))
    while (Duration.toSeconds(yield* Queue.take(watched.sleeps)) !== 2) {}
    yield* Fiber.interrupt(watched.fiber)
    expect(calls.at(-1)?.url).toContain("/resp_1/cancel")
    expect(calls.at(-1)?.method).toBe("POST")
  }),
)

it.effect("preserves partial text for incomplete jobs", () =>
  Effect.gen(function* () {
    const result = yield* run(
      "2h",
      [],
      [{ ...queued, status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [message] }],
    )
    expect(result.text).toBe("Hello!")
  }),
)

it.effect("surfaces failed, cancelled and malformed jobs without resubmission", () =>
  Effect.gen(function* () {
    for (const reply of [
      { ...queued, status: "failed", error: { code: "invalid_request_error", message: "Unsupported window" } },
      { ...queued, status: "cancelled" },
      { status: "queued" },
      { status: "completed" },
    ]) {
      const calls: Call[] = []
      const error = yield* Effect.flip(run("8h", calls, [reply]))
      expect(error.message.length).toBeGreaterThan(0)
      expect(calls).toHaveLength(1)
    }
  }),
)

it.effect("keeps polling the same job across eight hours and a temporary outage", () =>
  Effect.gen(function* () {
    const calls: Call[] = []
    const result = yield* settle(
      run("8h", calls, [...Array(966).fill(queued), 503, { ...queued, status: "completed", output: [message] }]),
      30,
    )
    expect(result.text).toBe("Hello!")
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1)
    expect(calls).toHaveLength(968)
  }),
)

it.effect("rejects unsupported windows and ChatGPT sign-in before sending", () =>
  Effect.gen(function* () {
    for (const [window, baseURL] of [
      ["3h", "https://api.openai.test/v1"],
      ["2h", "https://chatgpt.com/backend-api/codex"],
    ]) {
      const model = openai({ apiKey: "fake", baseURL, native: { backgroundCompletionWindow: window } }).model(
        "gpt-6.1-terra",
      )
      const error = yield* generateResponse(ai.request({ model, prompt: "Hello" })).pipe(
        Effect.provide(dynamicResponse(() => Effect.die("Unexpected HTTP request"))),
        Effect.flip,
      )
      expect(error.reason._tag).toBe("InvalidRequest")
    }
  }),
)

it.effect("a session can disable a configured background window and restore streaming", () =>
  Effect.gen(function* () {
    const model = openai({
      apiKey: "fake",
      baseURL: "https://api.openai.test/v1",
      backgroundCompletionWindow: "2h",
    }).model("gpt-6.1-terra")
    const result = yield* generateResponse(
      ai.request({ model, prompt: "Hello", native: { backgroundCompletionWindow: false } }),
    ).pipe(
      Effect.provide(
        dynamicResponse((input) =>
          Effect.sync(() => {
            const body = JSON.parse(input.text)
            expect(body.stream).toBe(true)
            expect(body.background).toBeUndefined()
            expect(body.background_options).toBeUndefined()
            return input.respond(
              sseEvents(
                { type: "response.output_item.done", item: message },
                { type: "response.completed", response: { id: "resp_1" } },
              ),
              { headers: { "content-type": "text/event-stream" } },
            )
          }),
        ),
      ),
    )
    expect(result.text).toBe("Hello!")
  }),
)

for (const model of ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"]) {
  it.effect(`sends both discounted windows through Responses for ${model}`, () =>
    Effect.gen(function* () {
      for (const window of ["2h", "8h"] as const) {
        const calls: Call[] = []
        const result = yield* settle(
          run(window, calls, [queued, { ...queued, status: "completed", output: [message] }], model),
          30,
        )
        expect(result.text).toBe("Hello!")
        expect(calls.map((call) => call.method)).toEqual(["POST", "GET"])
        expect(new URL(calls[0].url).pathname).toBe("/v1/responses")
        expect(JSON.parse(calls[0].body)).toMatchObject({
          model,
          background: true,
          background_options: { completion_window: window },
          service_tier: "default",
          stream: false,
        })
      }
    }),
  )
}

it.effect("reports an unsupported model rejection without retrying at standard price", () =>
  Effect.gen(function* () {
    const calls: Call[] = []
    const error = yield* Effect.flip(run("2h", calls, [400], "gpt-5.2"))
    expect(error.message).toContain("Unsupported completion window")
    expect(error.isRetryable).toBe(false)
    expect(calls).toHaveLength(1)
    expect(JSON.parse(calls[0].body).background_options.completion_window).toBe("2h")
  }),
)

it.effect("requests encrypted reasoning at creation and replays it alongside the continuation ID", () =>
  Effect.gen(function* () {
    const calls: Call[] = []
    const model = openai({
      apiKey: "fake",
      baseURL: "https://api.openai.test/v1",
      backgroundCompletionWindow: "8h",
      include: ["reasoning.encrypted_content", "web_search_call.action.sources"],
    }).model("gpt-6.1-terra")
    const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque-state" }
    const http = dynamicResponse((input) =>
      Effect.gen(function* () {
        yield* observe(calls, input)
        if (calls.length === 1) return json(input, queued)
        return json(input, {
          id: calls.length === 2 ? queued.id : "resp_2",
          status: "completed",
          output: calls.length === 2 ? [reasoning, message] : [message],
        })
      }),
    )
    const first = Message.user("Hello")
    const options = { model, affinity: "session_1" }
    const response = yield* settle(
      generateResponse(ai.request({ ...options, messages: [first] })).pipe(Effect.provide(http)),
      30,
    )
    yield* generateResponse(
      ai.request({ ...options, messages: [first, response.message, Message.user("Continue")] }),
    ).pipe(Effect.provide(http))
    expect(calls.map((call) => call.method)).toEqual(["POST", "GET", "POST"])
    expect(new URL(calls[1].url).searchParams.getAll("include[]")).toEqual(["web_search_call.action.sources"])
    for (const call of [calls[0], calls[2]]) {
      expect(JSON.parse(call.body)).toMatchObject({
        store: false,
        include: ["reasoning.encrypted_content", "web_search_call.action.sources"],
        background_options: { completion_window: "8h", continuation_id: "session_1" },
      })
    }
    expect(JSON.parse(calls[2].body).input).toContainEqual(reasoning)
  }),
)
