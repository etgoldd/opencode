import { Effect, Stream } from "effect"
import { Headers, HttpClientRequest } from "effect/http"
import { RequestExecutor } from "../route/executor.js"
import type { Transport } from "../route/transport/index.js"
import type { Prepared as ChannelPrepared } from "./open-responses-channel.js"
import { ProviderShared } from "./shared.js"
import type { OpenAIResponsesBody } from "./openai-responses.js"

type Prepared = ChannelPrepared & { readonly background?: { readonly include?: readonly string[] } }

export const discountedBackground = (
  channel: Transport<OpenAIResponsesBody, ChannelPrepared, string>,
): Transport<OpenAIResponsesBody, Prepared, string> => ({
  id: channel.id,
  prepare: (input) =>
    Effect.gen(function* () {
      const window = input.request.native?.backgroundCompletionWindow
      if (window === undefined || window === false) return yield* channel.prepare(input)
      if (window !== "2h" && window !== "8h")
        return yield* ProviderShared.invalidRequest("backgroundCompletionWindow must be 2h or 8h")

      // Apply after user overlays, before auth and compression. Discounted jobs cannot stream.
      const http = input.request.http
      const { stream_options: _, ...overlay } = http?.body ?? {}
      const body = {
        ...overlay,
        background: true,
        background_options: {
          continuation_id: input.request.affinity,
          ...(ProviderShared.isRecord(overlay.background_options) ? overlay.background_options : {}),
          completion_window: window,
        },
        service_tier: "default",
        stream: false,
      }
      const prepared = yield* channel.prepare({
        ...input,
        webSocket: undefined,
        body: { ...input.body, stream_options: undefined },
        request: { ...input.request, http: { ...http, body } },
      })
      if (new URL(prepared.http.request.url).hostname === "chatgpt.com")
        return yield* ProviderShared.invalidRequest("Discounted background processing requires OpenAI API credentials")
      // Request encrypted reasoning on the stateless create only. OpenAI treats
      // the polling target as persisted and rejects this include on retrieval.
      const include = input.body.include?.filter((field) => field !== "reasoning.encrypted_content")
      return { ...prepared, background: { include } }
    }),
  execute: (prepared, request, runtime, options) =>
    Effect.gen(function* () {
      if (!prepared.background) return yield* channel.execute(prepared, request, runtime, options)
      const post = prepared.http.request
      const execute = RequestExecutor.withTimeout(
        RequestExecutor.withTls(runtime.http.execute, request.http?.tls),
        request.http?.timeout,
      )
      const read = Effect.fnUntraced(function* (req: HttpClientRequest.HttpClientRequest) {
        const result = yield* execute(req, prepared.http.middleware)
        const text = yield* RequestExecutor.responseText(result)
        const data = yield* ProviderShared.parseJson("openai-responses", text, "Invalid background response")
        if (!ProviderShared.isRecord(data) || typeof data.status !== "string")
          return yield* ProviderShared.eventError("openai-responses", "Missing background response status", text)
        return { data, http: RequestExecutor.responseHttp(result) }
      })
      let result = yield* read(post)
      const pending = () => result.data.status === "queued" || result.data.status === "in_progress"
      if (pending()) {
        const id = result.data.id
        if (typeof id !== "string" || !id)
          return yield* ProviderShared.eventError("openai-responses", "Missing background response ID")
        const url = new URL(post.url)
        url.pathname += "/" + encodeURIComponent(id)
        const headers = Headers.removeMany(post.headers, ["content-length", "content-type", "content-encoding"])
        const retrieve = new URL(url)
        for (const field of prepared.background.include ?? []) retrieve.searchParams.append("include[]", field)
        const get = HttpClientRequest.get(retrieve, { headers })
        const poll = Effect.gen(function* () {
          let delay = 2
          while (pending()) {
            yield* Effect.sleep(delay * 1000)
            delay = Math.min(delay * 2, 30)
            // Retry retrieval locally. Retrying the entire request would create a second paid job.
            result = yield* Effect.scoped(read(get)).pipe(
              Effect.retry({ times: 3, while: (error) => error.isRetryable }),
              Effect.mapError((error) =>
                ProviderShared.eventError(
                  "openai-responses",
                  "Could not retrieve background response " + id + ": " + error.message,
                  undefined,
                  error,
                ),
              ),
            )
          }
        })
        yield* poll.pipe(
          Effect.onInterrupt(() => {
            url.pathname += "/cancel"
            return execute(HttpClientRequest.post(url, { headers }), prepared.http.middleware).pipe(
              Effect.timeout(5000),
              Effect.ignore,
            )
          }),
        )
      }
      const response = result.data
      const status = response.status
      if (status !== "completed" && status !== "incomplete" && status !== "failed")
        return yield* ProviderShared.eventError("openai-responses", "Background response ended with status " + status)
      // Reuse the Responses parser's done-only handling for text, reasoning and tool calls.
      const output = status === "failed" ? [] : response.output
      if (!Array.isArray(output))
        return yield* ProviderShared.eventError("openai-responses", "Missing background response output")
      const frames = output.map((item, output_index) =>
        ProviderShared.encodeJson({ type: "response.output_item.done", output_index, item }),
      )
      frames.push(ProviderShared.encodeJson({ type: "response." + status, response }))
      return { http: result.http, frames: Stream.fromIterable(frames) }
    }),
})
