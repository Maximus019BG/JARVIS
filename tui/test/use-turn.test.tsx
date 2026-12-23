import { expect, test } from "bun:test"
import { testRender } from "@opentui/react/test-utils"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { act } from "react"
import { appendMessages, createSession } from "../src/agent/session.ts"
import { ConfigSchema } from "../src/config/config.ts"
import { NO_EXTENSIONS } from "../src/extend/extensions.ts"
import { useTurn, type Turn } from "../src/ui/use-turn.ts"
import "./fixtures/mock-provider.ts"

const config = ConfigSchema.parse({
  model: "mock/test",
  provider: {
    mock: { npm: join(import.meta.dir, "fixtures", "mock-provider.ts"), export: "createMock", models: { test: {} } },
  },
})

test("a full context compacts once and retries once in the terminal app", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jarvis-turn-"))
  const session = createSession(cwd)
  appendMessages(session, [{ role: "user", content: "one" }, { role: "assistant", content: "earlier" }])
  globalThis.mockCalls = []
  globalThis.mockSteps = [[{ type: "error", error: "prompt is too long" }], [{ type: "text", text: "all done" }]]

  let turn!: Turn
  function Probe() {
    turn = useTurn({ config, cwd, extensions: NO_EXTENSIONS, mcpTools: {}, session, notes: [], agent: "build", model: "mock/test" })
    return <text>{turn.busy ? "busy" : "idle"}</text>
  }
  const { renderer } = await testRender(<Probe />, { width: 40, height: 5 })
  await act(async () => {
    turn.send("two")
    for (let i = 0; i < 200 && !turn.items.some((item) => "text" in item && item.text === "all done"); i++) await Bun.sleep(10)
    await Bun.sleep(20)
  })

  const text = JSON.stringify(turn.items)
  expect(text.match(/compacting and retrying/g)).toHaveLength(1)
  expect(text).toContain("all done")
  // The failed request, the summary, the retry.
  expect(globalThis.mockCalls).toHaveLength(3)
  expect(session.messages.at(-1)).toMatchObject({ role: "assistant" })
  renderer.destroy()
})
