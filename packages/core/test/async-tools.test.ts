import { expect, test } from "bun:test"
import { AsyncTools } from "@opencode/core/session/runner/async-tools"

const names = new Set(["notify"])
const protocol = AsyncTools.protocol({ startTag: "<send>", endTag: "</send>" }, undefined, names)!

test("splits at any character and handles multiple actions and an authoritative end", () => {
  const first = '<send>notify {"text":"a"}</send>'
  const second = '<send>\nnotify {"text":"b"}\n</send>'
  const source = "left" + first + second + "right"
  for (let i = 0; i <= source.length; i++) {
    const parser = AsyncTools.parser(protocol)
    const parts = [...parser.delta(source.slice(0, i)), ...parser.delta(source.slice(i)), ...parser.end(source)]
    expect(parts.filter((part) => part.type === "action")).toEqual([
      { type: "action", name: "notify", source: first, input: { text: "a" } },
      { type: "action", name: "notify", source: second, input: { text: "b" } },
    ])
    expect(parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")).toBe("leftright")
  }
  expect(AsyncTools.parser(protocol).end(first)).toHaveLength(1)
})

test("fails closed for malformed, unavailable and incomplete actions", () => {
  const parser = AsyncTools.parser(protocol)
  const parts = parser.end("<send>notify []</send><send>shell {}</send><send>notify {</send><send>notify {}")
  expect(parts).toHaveLength(4)
  expect(parts.every((part) => part.type === "action" && !!part.error)).toBe(true)
  expect(AsyncTools.parser(protocol).end("normal <se")).toEqual([{ type: "text", text: "normal <se" }])
})

test("session toggle overrides config, ambiguous delimiters disable parsing", () => {
  expect(AsyncTools.protocol(false, undefined, names)).toBeUndefined()
  expect(AsyncTools.protocol(true, false, names)).toBeUndefined()
  expect(AsyncTools.protocol(false, true, names)?.startTag).toBe("[[async-toolcall]]")
  expect(AsyncTools.protocol({ startTag: "a", endTag: "a" }, true, names)).toBeUndefined()
})
