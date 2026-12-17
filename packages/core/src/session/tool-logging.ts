import { Global } from "@opencode/util/global"
import path from "node:path"

// Logging is a runtime choice for one session. Snapshot it when a turn starts.
const roots = new Map<string, string>()

export function directory(sessionID: string) {
  return roots.get(sessionID)
}

export function configure(sessionID: string, cwd: string, args: string[]) {
  const [action, folder] = args
  const current = directory(sessionID)
  if (
    args.length > 2 ||
    (action !== undefined && action !== "on" && action !== "off") ||
    (folder !== undefined && action !== "on")
  )
    throw new Error("Usage: /log-toolcalls [on [directory] | off]")
  if (action === "off" || (!action && current)) {
    roots.delete(sessionID)
    return "Tool call logging disabled for this session"
  }
  const root = folder ? path.resolve(cwd, folder) : (current ?? path.join(Global.Path.data, "tool-analytics"))
  roots.set(sessionID, root)
  return `Logging raw tool arguments and results to ${path.join(root, sessionID)}`
}
