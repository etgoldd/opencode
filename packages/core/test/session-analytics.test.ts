import { expect, test } from "bun:test"
import { StreamEvent } from "@opencode/ai/effect"
import { Attempt, Turn } from "@opencode/core/session/analytics"

test("nested MCP calls inherit script purpose and remain separate from visible output", () => {
  const turn = new Turn("", {}, true, false, new Map([["test_read", { server: "test", originalName: "read" }]]))
  const step = new Attempt(turn, "msg", {})
  turn.steps.push(step)
  const call = step.call(
    StreamEvent.toolCall({
      id: "outer",
      name: "execute",
      input: { code: "// @purpose Find movement speed\nreturn 1" },
    }),
  )
  expect(call.input).toEqual({ code: "return 1" })
  step.start("inner", "test_read", { file: "secret" }, "outer")
  step.end("inner", "completed", "very long intermediate result")
  step.end("outer", "completed", "short")
  expect(turn.calls[1]).toMatchObject({
    parentId: "outer",
    source: "mcp",
    server: "test",
    purpose: "Find movement speed",
    purposeSource: "inherited",
  })
  expect(turn.calls[1].estimatedVisibleOutputTokens).toBeUndefined()
  expect(turn.calls[1].payload).toBeUndefined()
  expect(JSON.stringify(turn.calls)).not.toContain("secret")
  expect(turn.pending.size).toBe(0)
})

test("preserves native purpose parameters and disabled script annotations", () => {
  const turn = new Turn("", {}, false, false)
  const step = new Attempt(turn, "msg", {})
  const input = { _purpose: "native", code: "// @purpose leave alone\nreturn 1" }
  expect(step.call(StreamEvent.toolCall({ id: "test", name: "execute", input })).input).toEqual(input)
  expect(turn.calls[0].purposeSource).toBe("inferred")
})
