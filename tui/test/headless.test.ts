import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { latestSession, listSessions } from "../src/agent/session.ts"
import { jsonReport, runHeadless } from "../src/cli/headless.ts"
import { ConfigSchema } from "../src/config/config.ts"
import type { MockPart } from "./fixtures/mock-provider.ts"

const config = ConfigSchema.parse({
  model: "mock/test",
  provider: {
    mock: { npm: join(import.meta.dir, "fixtures", "mock-provider.ts"), export: "createMock", models: { test: {} } },
  },
})

function script(...steps: MockPart[][]) {
  globalThis.mockSteps = steps
  globalThis.mockCalls = []
}

const workspace = () => mkdtempSync(join(tmpdir(), "jarvis-headless-"))

beforeEach(() => script())

describe("runHeadless", () => {
  test("refuses an empty prompt", () => {
    expect(runHeadless({ config, prompt: "  ", yes: true, cwd: workspace() })).rejects.toThrow(/nothing to do/)
  })

  test("persists the turn so the session can be resumed", async () => {
    const cwd = workspace()
    script([{ type: "text", text: "hello" }])
    await runHeadless({ config, prompt: "say hi", yes: true, cwd })

    const session = latestSession(cwd)
    expect(session?.messages).toHaveLength(2)
    expect(session?.title).toBe("say hi")
  })

  test("--continue keeps one session and carries the history into the next turn", async () => {
    const cwd = workspace()
    script([{ type: "text", text: "first" }])
    await runHeadless({ config, prompt: "one", yes: true, cwd })

    script([{ type: "text", text: "second" }])
    await runHeadless({ config, prompt: "two", yes: true, cwd, resume: true })

    expect(listSessions(cwd)).toHaveLength(1)
    expect(latestSession(cwd)?.messages).toHaveLength(4)
    // The second call must have been given the first exchange, not just the new prompt.
    expect(JSON.stringify(globalThis.mockCalls[0])).toContain("first")
  })

  test("without --continue each run starts its own session", async () => {
    const cwd = workspace()
    script([{ type: "text", text: "a" }])
    await runHeadless({ config, prompt: "one", yes: true, cwd })
    script([{ type: "text", text: "b" }])
    await runHeadless({ config, prompt: "two", yes: true, cwd })

    expect(listSessions(cwd)).toHaveLength(2)
  })
})

const read = (id: string): MockPart => ({ type: "tool", id, name: "read", input: { filePath: "hello.txt" } })
const project = () => {
  const cwd = workspace()
  writeFileSync(join(cwd, "hello.txt"), "line one\n")
  return cwd
}

describe("a run that fails", () => {
  test("on the second step says so, and saves the finished step", async () => {
    const cwd = project()
    script([read("c1")], [{ type: "error", error: "429 slow down" }])
    const result = await runHeadless({ config, prompt: "read it", yes: true, cwd })
    expect(result.error).toBe("429 slow down")
    expect(JSON.stringify(latestSession(cwd)?.messages)).toContain("line one")
  })

  test("because the context is full compacts once, then carries on after the finished step", async () => {
    const cwd = project()
    script([{ type: "text", text: "old answer" }])
    await runHeadless({ config, prompt: "one", yes: true, cwd })

    script([read("c1")], [{ type: "error", error: "prompt is too long" }], [{ type: "text", text: "all done" }])
    const result = await runHeadless({ config, prompt: "two", yes: true, cwd, resume: true })
    expect(result.error).toBeUndefined()
    expect(result.text).toBe("all done")
    // Two steps, one summary, one retry; the retry was given the file it had already read.
    expect(globalThis.mockCalls).toHaveLength(4)
    expect(JSON.stringify(globalThis.mockCalls[3])).toContain("line one")
    expect(JSON.stringify(globalThis.mockCalls[3])).not.toContain("old answer")
    expect(result.tools).toHaveLength(1)
    // Both attempts were paid for: three steps at 10 in / 5 out.
    expect(result.usage).toMatchObject({ input: 30, output: 15 })
  })

  test("the same way twice does not compact forever", async () => {
    const cwd = project()
    script([{ type: "text", text: "old answer" }])
    await runHeadless({ config, prompt: "one", yes: true, cwd })
    script([{ type: "error", error: "prompt is too long" }], [{ type: "error", error: "prompt is too long" }])
    const result = await runHeadless({ config, prompt: "two", yes: true, cwd, resume: true })
    expect(result.error).toBe("prompt is too long")
    expect(globalThis.mockCalls).toHaveLength(3)
  })

  test("stopped during its first step still says what it did", async () => {
    const cwd = project()
    script([{ type: "text", text: "starting" }, { type: "tool", id: "c1", name: "bash", input: { command: "sleep 5", description: "wait" } }])
    const result = await runHeadless({ config, prompt: "go", yes: true, cwd, json: true, abort: AbortSignal.timeout(400) })
    expect(JSON.parse(jsonReport(result))).toMatchObject({
      ok: false,
      text: "starting",
      error: "interrupted",
      sessionId: latestSession(cwd)!.id,
      tools: [{ name: "bash", failed: true, refused: false }],
    })
  })

  test("with nothing to compact keeps the provider's error", async () => {
    script([{ type: "error", error: "prompt is too long" }])
    const result = await runHeadless({ config, prompt: "one", yes: true, cwd: workspace() })
    expect(result.error).toBe("prompt is too long")
  })
})

describe("jsonReport", () => {
  test("lists tools with refusals, and leaves out a cost it does not know", async () => {
    const cwd = project()
    script([read("c1"), { type: "tool", id: "c2", name: "write", input: { filePath: "a", content: "x" } }], [{ type: "text", text: "hi" }])
    const report = JSON.parse(jsonReport(await runHeadless({ config, prompt: "go", yes: false, cwd, json: true })))
    expect(report).toMatchObject({ ok: true, text: "hi", model: "mock/test", sessionId: latestSession(cwd)!.id })
    expect(report.usage).toEqual({ input: 20, output: 10 })
    expect(report.tools).toEqual([
      { name: "read", input: { filePath: "hello.txt" }, failed: false, refused: false },
      { name: "write", input: { filePath: "a", content: "x" }, failed: true, refused: true },
    ])
  })
})

test("jsonReport keeps a subagent's calls apart from its parent's when the ids match", async () => {
  script(
    [{ type: "tool", id: "call_0", name: "task", input: { agent: "build", prompt: "write a", description: "w" } }],
    [{ type: "tool", id: "call_0", name: "write", input: { filePath: "a", content: "x" } }],
    [{ type: "text", text: "could not" }],
    [{ type: "text", text: "done" }],
  )
  const result = await runHeadless({ config, prompt: "go", yes: false, cwd: project(), json: true })
  expect(result.tools.map(({ name, failed, refused }) => ({ name, failed, refused }))).toEqual([
    { name: "task", failed: false, refused: false },
    { name: "write", failed: true, refused: true },
  ])
})

/** The real command, against a server that speaks just enough of the OpenAI protocol. */
describe("jarvis run", () => {
  const home = workspace()
  const steps: (object | number | "drop")[] = []
  /** Sends half an answer and then cuts the connection, which `Bun.serve` cannot do. */
  const cut = Bun.listen({
    hostname: "localhost",
    port: 0,
    socket: {
      data(socket) {
        const half = `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "half an" }, finish_reason: null }] })}\n\n`
        socket.write(`HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n${half.length.toString(16)}\r\n${half}\r\n`)
        setTimeout(() => socket.terminate(), 50)
      },
    },
  })
  const server = Bun.serve({
    port: 0,
    fetch: () => {
      const step = steps.shift() ?? { content: "done" }
      if (typeof step === "number") return Response.json({ error: { message: "out of credit" } }, { status: step })
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      if (step === "drop") return Response.redirect(`http://localhost:${cut.port}/`, 307)
      const body = chunk({ role: "assistant", ...step }, null) + chunk({}, "tool_calls" in step ? "tool_calls" : "stop") + "data: [DONE]\n\n"
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    },
  })
  mkdirSync(join(home, "jarvis"), { recursive: true })
  writeFileSync(
    join(home, "jarvis", "jarvis.jsonc"),
    JSON.stringify({
      model: "fake/m",
      provider: { fake: { npm: "@ai-sdk/openai-compatible", options: { baseURL: `http://localhost:${server.port}/v1`, apiKey: "none" }, models: { m: {} } } },
    }),
  )
  afterAll(() => {
    server.stop(true)
    cut.stop(true)
  })

  const jarvis = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "index.tsx"), "run", ...args], {
      cwd: project(),
      env: { ...process.env, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { code: await child.exited, out, err }
  }
  const call = { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read", arguments: '{"filePath":"hello.txt"}' } }] }

  test("prints the answer and exits 0", async () => {
    steps.splice(0, 9, { content: "hello there" })
    const { code, out } = await jarvis("say", "hi")
    expect({ code, out }).toEqual({ code: 0, out: "hello there\n" })
  })

  test("exits 1 when the provider fails after a tool has run", async () => {
    steps.splice(0, 9, call, 400)
    const { code, err } = await jarvis("read it")
    expect(code).toBe(1)
    expect(err).toContain("out of credit")
  })

  test("--json keeps a plugin's console.log out of the report", async () => {
    mkdirSync(join(home, "jarvis", "plugins"), { recursive: true })
    const plugin = join(home, "jarvis", "plugins", "loud.ts")
    writeFileSync(plugin, 'console.log("plugin says hi")\nexport default () => ({})\n')
    steps.splice(0, 9, { content: "ok" })
    const { out, err } = await jarvis("--json", "hi")
    rmSync(plugin)
    expect(err).toContain("plugin says hi")
    expect(JSON.parse(out)).toMatchObject({ ok: true, text: "ok" })
  })

  test("--json prints one object on success, on failure, and when it cannot start", async () => {
    const parsed = async (...args: string[]) => {
      const { code, out } = await jarvis(...args)
      expect(out.trimEnd().split("\n")).toHaveLength(1)
      return { code, report: JSON.parse(out) }
    }
    steps.splice(0, 9, call, { content: "ok" })
    expect(await parsed("--json", "read it")).toMatchObject({ code: 0, report: { ok: true, text: "ok", tools: [{ name: "read", failed: false }] } })
    steps.splice(0, 9, call, 400)
    expect(await parsed("--json", "read it")).toMatchObject({ code: 1, report: { ok: false, error: expect.stringContaining("out of credit"), tools: [{ name: "read" }] } })
    steps.splice(0, 9, call, "drop")
    expect(await parsed("--json", "read it")).toMatchObject({ code: 1, report: { ok: false, text: "half an", sessionId: expect.any(String), tools: [{ name: "read", failed: false }] } })
    expect(await parsed("--json", "--bogus", "hi")).toMatchObject({ code: 1, report: { ok: false, error: expect.stringContaining("--bogus") } })
    expect(await parsed("--json", "-m", "nope/none", "hi")).toMatchObject({ code: 1, report: { ok: false } })
  }, 20_000)
})
