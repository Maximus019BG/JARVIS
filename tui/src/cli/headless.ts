import { errorMessage, run, type AgentEvent, type RunResult } from "../agent/agent.ts"
import { compactSession, withOverflowRetry } from "../agent/compact.ts"
import { appendMessages, openSession } from "../agent/session.ts"
import type { Config } from "../config/config.ts"
import { loadExtensions } from "../extend/extensions.ts"
import { startMcp } from "../extend/mcp.ts"
import { constantAsker, PermissionGate } from "../permission.ts"

export type HeadlessOptions = {
  config: Config
  prompt: string
  model?: string
  agent?: string
  /** Approve every permission request. Without it, tools that need approval fail. */
  yes: boolean
  /** Continue a specific session, as `--session`. */
  session?: string
  /** Continue the most recent session in `cwd`, as `--continue`. */
  resume?: boolean
  cwd?: string
  /** Keep stdout empty, for a caller that prints `jsonReport` there. Traces still go to stderr. */
  json?: boolean
  /** Aborts the run from outside — a worker's per-job timeout, say. */
  abort?: AbortSignal
}

/** One tool call, as `jarvis run --json` lists it. A call that never finished counts as failed. */
export type ToolReport = { name: string; input: unknown; failed: boolean; refused: boolean }

export type HeadlessResult = RunResult & { sessionId: string; durationMs: number; tools: ToolReport[] }

/** The one line `jarvis run --json` prints. */
export function jsonReport(result: HeadlessResult): string {
  const { input, output, cost } = result.usage
  return JSON.stringify({
    ok: !result.error && !result.interrupted,
    text: result.text,
    error: result.error ?? (result.interrupted ? "interrupted" : undefined),
    sessionId: result.sessionId,
    model: result.model,
    // No `cost` for a model with no known price, so nobody reads 0 as free.
    // ponytail: the main agent only, like the stderr line; subagent tokens are not added.
    usage: { input, output, ...(cost > 0 ? { cost } : {}) },
    durationMs: result.durationMs,
    tools: result.tools,
  })
}

/** Renders agent events as plain lines for non-interactive use and piping. */
function print(event: AgentEvent, json: boolean, prefix = "") {
  switch (event.type) {
    case "text":
      if (!json) process.stdout.write(event.text)
      break
    case "tool-start":
      process.stderr.write(`${prefix}· ${event.name} ${JSON.stringify(event.input).slice(0, 160)}\n`)
      break
    case "tool-end":
      if (event.failed) process.stderr.write(`${prefix}✗ ${event.name}: ${event.output.split("\n")[0]}\n`)
      break
    case "sub":
      print(event.event, json, `${prefix}  ${event.agent} `)
      break
    case "error":
      process.stderr.write(`${prefix}error: ${event.message}\n`)
      break
    default:
      break
  }
}

export async function runHeadless(options: HeadlessOptions): Promise<HeadlessResult> {
  if (!options.prompt.trim()) throw new Error("nothing to do — pass a prompt, e.g. jarvis run 'fix the build'")
  const cwd = options.cwd ?? process.cwd()
  const json = options.json ?? false
  const started = Date.now()
  /** Every call in the order it started, subagents' included. */
  const tools: ToolReport[] = []
  /**
   * The latest call under each agent and id: some servers start counting ids again on every
   * request, so a subagent's first call can have the id of the `task` call that started it.
   * ponytail: two parallel subagents of the same agent still collide; carrying the task call's
   * id on `sub` events would tell them apart.
   */
  const running = new Map<string, ToolReport>()
  const track = (event: AgentEvent, scope = ""): void => {
    if (event.type === "sub") return track(event.event, `${scope}${event.agent}/`)
    if (event.type === "tool-start") {
      const call = { name: event.name, input: event.input, failed: true, refused: false }
      tools.push(call)
      running.set(scope + event.id, call)
    } else if (event.type === "tool-end") {
      const call = running.get(scope + event.id)
      if (call) Object.assign(call, { failed: event.failed, refused: event.refused ?? false })
    }
  }
  // Persisted like an interactive turn, so `jarvis run` twice with -c continues a
  // conversation instead of starting over, and the TUI can pick the session up later.
  const session = openSession(cwd, { id: options.session, resume: options.resume })
  appendMessages(session, [{ role: "user", content: options.prompt }])

  const [extensions, mcp] = await Promise.all([loadExtensions(options.config, cwd), startMcp(options.config)])
  for (const error of [...extensions.errors, ...mcp.status.filter((s) => s.error).map((s) => `mcp ${s.server}: ${s.error}`)]) {
    process.stderr.write(`warning: ${error}\n`)
  }

  const controller = new AbortController()
  const onSigint = () => controller.abort()
  process.on("SIGINT", onSigint)
  // Either an interrupt at the terminal or the caller's own signal ends the run.
  const signal = options.abort ? AbortSignal.any([controller.signal, options.abort]) : controller.signal
  try {
    // Reads `session.messages` on each call, so the retry below sends the compacted history.
    const attempt = () =>
      run({
        config: options.config,
        cwd,
        messages: session.messages,
        agent: options.agent,
        model: options.model,
        gate: new PermissionGate(options.config.permission, constantAsker(options.yes)),
        extraTools: mcp.tools,
        extensions,
        sessionID: session.id,
        abort: signal,
        onEvent: (event) => {
          track(event)
          print(event, json)
        },
      })

    // Unattended runs go many steps deep and are the likeliest to fill the window, with
    // nobody watching to type /compact. Only turns before this one can be compacted, so a new
    // session still fails with the provider's error.
    const result = await withOverflowRetry(session, signal, attempt, async () => {
      process.stderr.write("context window exceeded — compacting and retrying\n")
      try {
        const { dropped } = await compactSession(options.config, session)
        process.stderr.write(`compacted ${dropped} messages\n`)
        return true
      } catch (error) {
        process.stderr.write(`could not compact: ${errorMessage(error)}\n`)
        return false
      }
    })
    appendMessages(session, result.messages)
    if (!json) process.stdout.write("\n")
    const { input, output, cost } = result.usage
    process.stderr.write(`\n${input} in / ${output} out${cost > 0 ? ` / $${cost.toFixed(4)}` : ""}\n`)
    // Returned rather than discarded so an in-process caller — `jarvis work` — can report
    // the outcome without parsing stdout, which mixes text and tool traces.
    return { ...result, sessionId: session.id, durationMs: Date.now() - started, tools }
  } finally {
    process.off("SIGINT", onSigint)
    await mcp.close()
  }
}
