export * as AsyncTools from "./async-tools.js"

import type { ToolDefinition } from "@opencode/ai/effect"
import type { ConfigExperimental } from "@opencode/schema/config/experimental"
import { isRecord } from "@opencode/util/record"
import { Result } from "effect"
import PROMPT from "./prompt/async-tools.txt"

export interface Protocol {
  readonly startTag: string
  readonly endTag: string
  readonly names: ReadonlySet<string>
}

export function protocol(
  setting: ConfigExperimental.Info["asyncToolCalls"],
  override: unknown,
  names: ReadonlySet<string>,
): Protocol | undefined {
  const config = typeof setting === "object" ? setting : { enabled: setting }
  if (!(typeof override === "boolean" ? override : (config.enabled ?? true)) || !names.size) return
  const startTag = config.startTag ?? "[[async-toolcall]]"
  const endTag = config.endTag ?? "[[/async-toolcall]]"
  if (!startTag.trim() || !endTag.trim() || startTag === endTag) return
  return { startTag, endTag, names }
}

export function prompt(protocol: Protocol, definitions: ReadonlyMap<string, ToolDefinition>) {
  const actions = Array.from(protocol.names, (name) => {
    const tool = definitions.get(name)!
    return [name, tool.description, JSON.stringify(tool.inputSchema)].join("\n")
  })
  return PROMPT.replace(/\$\{(START_TAG|END_TAG|OPENCODE_ASYNC_ACTIONS)\}/g, (_, key) =>
    key === "START_TAG" ? protocol.startTag : key === "END_TAG" ? protocol.endTag : actions.join("\n\n"),
  )
}

export type Part =
  | { type: "text"; text: string }
  | { type: "action"; source: string; name: string; input: Record<string, unknown>; error?: string }

// Keep only a possible delimiter prefix between chunks, plus the current action.
// A closing delimiter is reserved even inside JSON strings. No Markdown parsing.
export function parser(protocol: Protocol) {
  const { startTag, endTag, names } = protocol
  let pending = ""
  let body: string | undefined
  let received = ""
  let dispatched = false
  const push = (text: string, final = false): Part[] => {
    const parts: Part[] = []
    pending += text
    while (pending.length) {
      const tag = body === undefined ? startTag : endTag
      const position = pending.indexOf(tag)
      if (position < 0) {
        let n = final ? 0 : Math.min(tag.length - 1, pending.length)
        while (n && !pending.endsWith(tag.slice(0, n))) n--
        const value = pending.slice(0, pending.length - n)
        pending = pending.slice(value.length)
        if (body !== undefined) body += value
        else if (value) parts.push({ type: "text", text: value })
        break
      }
      const prefix = pending.slice(0, position)
      pending = pending.slice(position + tag.length)
      if (body === undefined) {
        if (prefix) parts.push({ type: "text", text: prefix })
        body = ""
        continue
      }
      dispatched = true
      const raw = body + prefix
      body = undefined
      const source = startTag + raw + endTag
      const match = /^\s*(\S+)\s+([\s\S]+)$/.exec(raw)
      const name = match?.[1] ?? ""
      const input: unknown = match && Result.getOrUndefined(Result.try(() => JSON.parse(match[2])))
      if (!names.has(name) || !isRecord(input)) {
        parts.push({
          type: "action",
          source,
          name: "async-toolcall",
          input: {},
          error: names.has(name) ? "Invalid background action arguments" : "Unknown or disabled background action",
        })
      } else parts.push({ type: "action", source, name, input })
    }
    if (final && body !== undefined) {
      dispatched = true
      parts.push({
        type: "action",
        source: startTag + body,
        name: "async-toolcall",
        input: {},
        error: "Incomplete background action",
      })
      body = undefined
    }
    return parts
  }
  return {
    dispatched: () => dispatched,
    delta(text: string) {
      received += text
      return push(text)
    },
    end(full?: string) {
      // Some providers repeat the entire text at text-end, others only emit it there.
      const rest = full?.startsWith(received) ? full.slice(received.length) : ""
      received = ""
      return push(rest, true)
    },
  }
}
