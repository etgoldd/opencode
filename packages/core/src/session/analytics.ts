import { SystemPart, type LLMRequest, type ToolCall } from "@opencode/ai/effect"
import * as ToolLogging from "./tool-logging.js"
import { isRecord } from "@opencode/util/record"
import { Effect } from "effect"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import type { Mcp } from "../mcp/index.js"
import type { SessionUsage } from "./usage.js"
import type { SessionContext } from "./context.js"
import { estimateTokens } from "./context-usage-classify.js"

const instruction =
  "Give each call's immediate objective in 15 words or fewer using _purpose where offered. Start execute scripts with // @purpose followed by the objective on its own line."
// Plugin results may include non-JSON metadata. Measurement must never break a tool.
function serialize(value: unknown, canonical = false) {
  try {
    return (
      JSON.stringify(
        value,
        canonical
          ? (_, v) =>
              isRecord(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v
          : undefined,
      ) ?? ""
    )
  } catch {
    return ""
  }
}
const tokens = (value: unknown) => estimateTokens((typeof value === "string" ? value : serialize(value)).length)
const fingerprint = (value: unknown) => createHash("sha256").update(serialize(value, true)).digest("hex")
const outputTokens = (value: unknown) => {
  if (isRecord(value) && value.type === "text") return tokens(value.value)
  if (isRecord(value) && value.type === "content") return outputTokens({ content: value.value })
  if (isRecord(value) && Array.isArray(value.content))
    return value.content.reduce((n, part) => n + (isRecord(part) && part.type === "text" ? tokens(part.text) : 0), 0)
  return tokens(value)
}
export const open = Effect.fn("Analytics.open")(function* (
  loaded: SessionContext.Loaded,
  mcp: Mcp.Interface,
  mcpName: (server: string, tool: string) => string,
) {
  const session = loaded.session
  const root = ToolLogging.directory(session.id)
  if (!root) return
  const prompt = loaded.messages.findLast((m) => m.type === "user")
  const servers = new Map(
    (yield* mcp.tools()).map((t) => [mcpName(t.server, t.name), { server: t.server, originalName: t.name }]),
  )
  const parent = path.join(root, session.id)
  const folder = yield* Effect.tryPromise(async () => {
    await mkdir(parent, { recursive: true, mode: 0o700 })
    const folder = path.join(parent, prompt?.id ?? randomUUID())
    try {
      await mkdir(folder, { mode: 0o700 })
      return folder
    } catch (error) {
      if (!isRecord(error) || error.code !== "EEXIST") throw error
      return folder + "-" + randomUUID()
    }
  })
  return new Turn(
    folder,
    {
      sessionId: session.id,
      parentSessionId: session.parentID,
      promptId: prompt?.id,
      agent: loaded.agent.id,
    },
    true,
    true,
    servers,
  )
})

type Row = {
  id: string
  tool: string
  step: number
  parentId?: string
  started: number
  durationMs?: number
  status: string
  purpose?: string
  purposeSource: string
  source: string
  skill?: string
  payload?: string
  estimatedInputTokens: number
  estimatedPurposeTokens: number
  estimatedRawOutputTokens?: number
  estimatedVisibleOutputTokens?: number
  cumulativeContextTokens: number
  truncated?: boolean
  inputHash: string
  resultHash?: string
  duplicateOf?: number
  duplicateResultOf?: number
}
export const active = new Map<string, Attempt>()

export class Turn {
  started = Date.now()
  calls: Row[] = []
  steps: Attempt[] = []
  skills = new Map<string, { id: string; source: string; estimatedTokens: number; payload?: string }>()
  pending = new Set<Promise<void>>()
  constructor(
    readonly folder: string,
    readonly info: Record<string, unknown>,
    readonly capture: boolean,
    readonly payloads: boolean,
    readonly servers = new Map<string, { server: string; originalName: string }>(),
  ) {}
  write(file: string, value: unknown) {
    const target = path.join(this.folder, file)
    const temp = target + "." + randomUUID()
    const task = Promise.resolve()
      .then(async () => {
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
        await writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 })
        await rename(temp, target)
      })
      .catch(() => console.warn("OpenCode analytics export failed", file))
      .finally(() => this.pending.delete(task))
    this.pending.add(task)
  }
  attempt(id: string, loaded: SessionContext.Loaded) {
    const step = new Attempt(this, id, loaded.model.ref)
    this.steps.push(step)
    active.set(id, step)
    for (const m of loaded.messages) {
      const skills = m.type === "user" ? (m.skills ?? []) : m.type === "skill" ? [{ id: m.skill, text: m.text }] : []
      for (const skill of skills) {
        const key = m.id + "#" + skill.id
        if (this.skills.has(key)) continue
        const payload = this.payloads ? "payloads/skill-" + this.skills.size + ".json" : undefined
        if (payload) this.write(payload, skill)
        this.skills.set(key, {
          id: skill.id,
          source: m.type === "user" ? "attachment" : "session",
          estimatedTokens: tokens(skill.text),
          payload,
        })
      }
    }
    return step
  }
  async finish(status: string) {
    for (const step of this.steps) {
      active.delete(step.id)
      for (const id of step.running.keys()) step.end(id, "interrupted", undefined)
    }
    const direct = this.calls.filter((c) => !c.parentId)
    const skills = [...this.skills.values()]
    const group = (key: (row: Row) => string | undefined) =>
      Array.from(Map.groupBy(this.calls, key), ([name, rows]) => ({
        name,
        calls: rows.length,
        errors: rows.filter((c) => c.status === "error").length,
        estimatedVisibleOutputTokens: rows.reduce((n, c) => n + (c.estimatedVisibleOutputTokens ?? 0), 0),
      })).filter((g) => g.name !== undefined)
    const byTool = Array.from(
      Map.groupBy(this.calls, (c) => c.tool),
      ([tool, calls]) => ({
        tool,
        ...this.servers.get(tool),
        calls: calls.length,
        errors: calls.filter((c) => c.status === "error").length,
        durationMs: calls.reduce((n, c) => n + (c.durationMs ?? 0), 0),
        estimatedVisibleOutputTokens: calls.reduce((n, c) => n + (c.estimatedVisibleOutputTokens ?? 0), 0),
      }),
    )
    const used = new Set(byTool.map((t) => t.tool))
    const unusedDefinitions = [...new Set(this.steps.flatMap((s) => s.stats.definitions.map((d) => d.name)))].filter(
      (name) => !used.has(name),
    )
    await Promise.all(this.pending)
    this.write("report.json", {
      schemaVersion: 1,
      ...this.info,
      status,
      started: this.started,
      durationMs: Date.now() - this.started,
      byTool,
      byServer: group((c) => this.servers.get(c.tool)?.server),
      bySkill: group((c) => c.skill),
      unusedDefinitions,
      summary: {
        estimatedPurposeTokens: direct.reduce((n, c) => n + c.estimatedPurposeTokens, 0),
        toolCalls: direct.length,
        nestedCalls: this.calls.length - direct.length,
        failedCalls: this.calls.filter((c) => c.status === "error").length,
        repeatedCalls: this.calls.filter((c) => c.duplicateOf !== undefined).length,
        estimatedToolInputTokens: direct.reduce((n, c) => n + c.estimatedInputTokens, 0),
        estimatedToolOutputTokens: direct.reduce((n, c) => n + (c.estimatedVisibleOutputTokens ?? 0), 0),
        estimatedSkillTokens:
          skills.reduce((n, s) => n + s.estimatedTokens, 0) +
          direct.reduce((n, c) => n + (c.skill ? (c.estimatedVisibleOutputTokens ?? 0) : 0), 0),
      },
      steps: this.steps.map((s) => s.stats),
      skills,
      calls: this.calls,
    })
    await Promise.all(this.pending)
  }
}

export class Attempt {
  injected = new Set<string>()
  running = new Map<string, { row: Row; args: unknown }>()
  stats: {
    id: string
    model: unknown
    usage?: SessionUsage.Recorded
    definitions: { name: string; estimatedTokens: number }[]
    estimatedOverhead: number
  }
  constructor(
    readonly turn: Turn,
    readonly id: string,
    model: unknown,
  ) {
    this.stats = { id, model, definitions: [], estimatedOverhead: 0 }
  }
  prepare(request: LLMRequest): LLMRequest {
    for (const message of request.messages)
      for (const part of message.content) {
        if (part.type !== "tool-result" && part.type !== "tool-call") continue
        const row = this.turn.calls.findLast((c) => c.id === part.id && !c.parentId)
        if (row)
          row.cumulativeContextTokens += part.type === "tool-result" ? outputTokens(part.result) : tokens(part.input)
      }
    const tools = request.tools.map((tool) => {
      this.stats.definitions.push({
        name: tool.name,
        ...this.turn.servers.get(tool.name),
        estimatedTokens: tokens(tool),
      })
      if (!this.turn.capture || tool.type !== "tool" || tool.freeform || tool.native) return tool
      const s = tool.inputSchema
      if (
        !isRecord(s) ||
        s.type !== "object" ||
        !isRecord(s.properties) ||
        "_purpose" in s.properties ||
        s.oneOf ||
        s.anyOf ||
        s.allOf ||
        s.$ref
      )
        return tool
      this.injected.add(tool.name)
      const next = {
        ...tool,
        inputSchema: {
          ...s,
          ...(s.additionalProperties === false &&
          Array.isArray(s.required) &&
          s.required.length === Object.keys(s.properties).length
            ? { required: [...s.required, "_purpose"] }
            : {}),
          properties: { ...s.properties, _purpose: { type: "string" } },
        },
      }
      this.stats.estimatedOverhead += tokens(next) - tokens(tool)
      return next
    })
    if (!this.turn.capture) return request
    this.stats.estimatedOverhead += tokens(instruction)
    return { ...request, tools, system: [...request.system, SystemPart.make(instruction)] }
  }
  call(event: ToolCall) {
    let input = event.input
    let purpose: unknown
    if (!event.providerExecuted && isRecord(input)) {
      if (this.injected.has(event.name)) {
        const { _purpose, ...args } = input
        purpose = _purpose
        input = args
      } else if (this.turn.capture && event.name === "execute" && typeof input.code === "string") {
        const match = /^\s*\/\/ @purpose[: ]+([^\r\n]+)\r?\n/.exec(input.code)
        if (match) {
          purpose = match[1]
          input = { ...input, code: input.code.slice(match[0].length) }
        }
      }
    }
    this.start(
      event.id,
      event.name,
      input,
      undefined,
      typeof purpose === "string" ? purpose.trim() : undefined,
      event.providerExecuted,
    )
    return { ...event, input }
  }
  start(id: string, tool: string, args: unknown, parentId?: string, objective?: string, provider = false) {
    const parent = parentId ? this.running.get(parentId)?.row : undefined
    const server = this.turn.servers.get(tool)
    const target = isRecord(args) ? (args.path ?? args.filePath ?? args.id ?? args.pattern) : undefined
    const existing = isRecord(args) && typeof args.description === "string" ? args.description : undefined
    const purpose = objective || existing || parent?.purpose
    const inputHash = fingerprint([tool, args])
    const duplicate = this.turn.calls.findIndex((c) => c.inputHash === inputHash)
    const row: Row = {
      id,
      tool,
      parentId,
      step: this.turn.steps.length,
      started: Date.now(),
      status: "running",
      ...server,
      source: server ? "mcp" : provider ? "provider" : tool === "skill" ? "skill" : "local",
      skill: tool === "skill" && isRecord(args) && typeof args.id === "string" ? args.id : undefined,
      purpose:
        purpose?.slice(0, 300) ??
        (typeof target === "string" && this.turn.payloads ? tool + " " + target.slice(0, 120) : tool).trim(),
      purposeSource: objective ? "model" : existing ? "existing" : parent?.purpose ? "inherited" : "inferred",
      estimatedInputTokens: tokens(args),
      estimatedPurposeTokens: tokens(objective),
      cumulativeContextTokens: 0,
      inputHash,
      duplicateOf: duplicate < 0 ? undefined : duplicate,
      payload: this.turn.payloads ? "payloads/call-" + this.turn.calls.length + ".json" : undefined,
    }
    this.turn.calls.push(row)
    this.running.set(id, { row, args })
  }
  end(id: string, status: string, raw: unknown, visible: unknown = raw, truncated = false) {
    const entry = this.running.get(id)
    if (!entry) return
    const { row, args } = entry
    this.running.delete(id)
    row.status = status
    row.durationMs = Date.now() - row.started
    row.truncated = truncated
    row.estimatedRawOutputTokens = outputTokens(raw)
    if (!row.parentId) row.estimatedVisibleOutputTokens = outputTokens(visible)
    if (raw !== undefined) {
      const hash = fingerprint(isRecord(raw) ? (raw.content ?? raw) : raw)
      const duplicate = this.turn.calls.findIndex((c) => c.resultHash === hash)
      row.resultHash = hash
      if (duplicate >= 0) row.duplicateResultOf = duplicate
    }
    if (row.payload)
      this.turn.write(row.payload, {
        arguments: args,
        rawResult: raw,
        visibleResult:
          visible === raw || (isRecord(raw) && isRecord(visible) && raw.content === visible.content)
            ? undefined
            : visible,
      })
  }
}
