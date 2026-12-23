import { describe, expect, test } from "bun:test"
import { testRender } from "@opentui/react/test-utils"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { act } from "react"
import { applyOps, type Op } from "../src/blueprint/ops.ts"
import { emptyDoc, parseDoc } from "../src/blueprint/schema.ts"
import { ensureRepo, readDoc, writeDoc } from "../src/blueprint/store.ts"
import { loadTheme } from "../src/config/theme.ts"
import { scriptedSource } from "../src/pi/hand-source.ts"
import { BlueprintEditor } from "../src/ui/components/blueprint-editor.tsx"
import { BlueprintPane } from "../src/ui/components/blueprint-view.tsx"

const theme = loadTheme("dark", process.cwd())

/**
 * Key presses, awaited.
 *
 * A plain string is typed as text — `pressKey("escape")` sends the six letters e-s-c-a-p-e
 * — so a named key goes in as its `KeyCodes` name and modifiers as the second argument.
 * Wrapped once here so no test has to remember which is which.
 */
type MockInput = { pressKey: (key: string, modifiers?: { ctrl?: boolean; shift?: boolean }) => unknown }
const presser =
  (mockInput: MockInput, flush: () => Promise<void>) =>
  async (key: string, modifiers?: { ctrl?: boolean; shift?: boolean }) => {
    await act(async () => {
      await mockInput.pressKey(key, modifiers)
    })
    await flush()
  }

/** A store with one small schematic in it: two parts, wired. */
function store() {
  const root = mkdtempSync(join(tmpdir(), "jarvis-bp-ui-"))
  ensureRepo(root)
  const built = applyOps(emptyDoc("circuit"), [
    { op: "addLayer", layer: { name: "power", color: "#ff0000" } },
    { op: "place", symbol: "electrical/resistor", at: [20, 20], label: "R1" },
    { op: "place", symbol: "electrical/lamp", at: [80, 60], label: "L1" },
  ]).doc
  const wired = applyOps(built, [{ op: "connect", from: "R1.2", to: "L1.1", layer: "l1" }]).doc
  writeDoc(root, "circuit", wired, "setup")
  return root
}

describe("blueprint pane", () => {
  test("draws the blueprint, its name and what is in it", async () => {
    const root = store()
    const { renderer, captureCharFrame, flush } = await testRender(
      <BlueprintPane root={root} name="circuit" revision={0} theme={theme} width={44} />,
      { width: 44, height: 24 },
    )
    await flush()
    const frame = captureCharFrame()
    expect(frame).toContain("circuit")
    // The labels are drawn into the picture, which is the point of the renderer change.
    expect(frame).toContain("R1")
    expect(frame).toContain("L1")
    expect(frame).toContain("2 parts")
    // Braille means something was actually drawn, not just captioned.
    expect(/[⠁-⣿]/.test(frame)).toBe(true)
    renderer.destroy()
  })

  test("a broken file shows its error rather than an empty box", async () => {
    const root = store()
    writeFileSync(join(root, "circuit.blueprint.json"), '{"schema": 1, "name": "circuit"}')
    const { renderer, captureCharFrame, flush } = await testRender(
      <BlueprintPane root={root} name="circuit" revision={0} theme={theme} width={44} />,
      { width: 44, height: 16 },
    )
    await flush()
    // The parse error, not a blank box — how a reader finds out the file is broken.
    expect(captureCharFrame()).toContain("circuit:")
    renderer.destroy()
  })
})

describe("blueprint editor", () => {
  test("opens on the drawing with the shared tool set", async () => {
    const root = store()
    const { renderer, captureCharFrame, flush } = await testRender(
      <BlueprintEditor root={root} name="circuit" theme={theme} onClose={() => {}} />,
      { width: 120, height: 30 },
    )
    await flush()
    const frame = captureCharFrame()
    // Same tools and same keys as the web toolbar, from `draw.ts`.
    expect(frame).toContain("Select")
    expect(frame).toContain("Rectangle")
    expect(frame).toContain("Freehand")
    expect(frame).toContain("connect")
    expect(frame).toContain("layers")
    expect(frame).toContain("2 parts")
    // The cursor: without it there is no way to tell where the next click lands.
    expect(frame).toContain("┼")
    // The hand gestures, listed before the camera is ever on.
    expect(frame).toContain("✊ undo")
    expect(frame).toContain("🤏 draw")
    renderer.destroy()
  })

  test("a short terminal clips the key list, not the status lines", async () => {
    const root = store()
    const { renderer, captureCharFrame, flush } = await testRender(
      <BlueprintEditor root={root} name="circuit" theme={theme} onClose={() => {}} />,
      { width: 120, height: 20 },
    )
    await flush()
    expect(captureCharFrame()).toContain("enter draw")
    expect(captureCharFrame()).toContain("v  Select") // rows clipped, not drawn over each other
    renderer.destroy()
  })

  test("f draws by hand: a scripted square snaps to one clean rect", async () => {
    const root = store()
    const before = readDoc(root, "circuit").entities.length
    const camera = { width: 640, height: 480, fps: 30 }
    const inset = 150
    const hold = (to: [number, number], frames: number, pinch: number, fingers = 1) => ({ to, frames, pinch, fingers })
    const { renderer, mockInput, captureCharFrame, flush } = await testRender(
      <BlueprintEditor
        root={root}
        name="circuit"
        theme={theme}
        onClose={() => {}}
        handSource={() =>
          scriptedSource(
            [
              hold([inset, inset], 8, 1),
              hold([inset, inset], 4, 0.2),
              hold([camera.width - inset, inset], 20, 0.2),
              hold([camera.width - inset, camera.height - inset], 20, 0.2),
              hold([inset, camera.height - inset], 20, 0.2),
              hold([inset, inset], 20, 0.2),
              hold([inset, inset], 6, 1),
            ],
            camera,
          )
        }
      />,
      { width: 120, height: 30 },
    )
    await flush()
    const press = presser(mockInput, flush)

    await press("f")
    await act(async () => {
      await Bun.sleep(50)
    })
    await flush()
    expect(captureCharFrame()).toContain("add rect")
    expect(captureCharFrame()).toContain("f stop")

    await press("f") // hand off
    expect(captureCharFrame()).toContain("1 unsaved")
    await press("w")
    const entities = readDoc(root, "circuit").entities
    expect(entities).toHaveLength(before + 1)
    expect(entities.at(-1)!.type).toBe("rect")
    renderer.destroy()
  })

  test("a shape picked before f is the shape the hand draws", async () => {
    const root = store()
    const camera = { width: 640, height: 480, fps: 30 }
    const hold = (to: [number, number], frames: number, pinch: number) => ({ to, frames, pinch, fingers: 1 })
    const { renderer, mockInput, flush } = await testRender(
      <BlueprintEditor
        root={root}
        name="circuit"
        theme={theme}
        onClose={() => {}}
        // A square: `auto` would make it a rect, so a line proves the pick reached the hand.
        handSource={() =>
          scriptedSource(
            [hold([150, 150], 8, 1), hold([150, 150], 4, 0.2), hold([490, 150], 20, 0.2), hold([490, 330], 20, 0.2), hold([150, 330], 20, 0.2), hold([150, 150], 20, 0.2), hold([150, 150], 6, 1)],
            camera,
          )
        }
      />,
      { width: 120, height: 30 },
    )
    await flush()
    const press = presser(mockInput, flush)
    await press("l")
    await press("f")
    await act(async () => {
      await Bun.sleep(50)
    })
    await flush()
    await press("w")
    expect(readDoc(root, "circuit").entities.at(-1)!.type).toBe("line")
    renderer.destroy()
  })

  test("q backs out of a half-drawn line before it turns the hand off", async () => {
    const root = store()
    let closed = false
    const { renderer, mockInput, captureCharFrame, flush } = await testRender(
      <BlueprintEditor
        root={root}
        name="circuit"
        theme={theme}
        onClose={() => (closed = true)}
        handSource={() => scriptedSource([{ to: [320, 240], frames: 2, pinch: 1, fingers: 1 }])}
      />,
      { width: 120, height: 30 },
    )
    await flush()
    const press = presser(mockInput, flush)
    await press("f")
    await press("l")
    await press("RETURN") // first end of a keyboard line
    await press("q")
    expect(captureCharFrame()).toContain("f stop") // the hand, and the camera, stay on
    await press("q")
    expect(captureCharFrame()).toContain("hand off")
    expect(closed).toBe(false)
    await press("q")
    expect(closed).toBe(true)
    renderer.destroy()
  })

  test("with gestures already on it opens drawing by hand, and says what it sees", async () => {
    const root = store()
    const { renderer, captureCharFrame, flush } = await testRender(
      <BlueprintEditor
        root={root}
        name="circuit"
        theme={theme}
        onClose={() => {}}
        handOnOpen
        // A held point, no pinch: the readout should name it rather than stay silent.
        handSource={() => scriptedSource([{ to: [320, 240], frames: 6, pinch: 1, fingers: 1 }])}
      />,
      { width: 120, height: 30 },
    )
    await flush()
    await act(async () => {
      await Bun.sleep(50)
    })
    await flush()
    const frame = captureCharFrame()
    expect(frame).toContain("f stop")
    expect(frame).toContain("👆 point")
    renderer.destroy()
  })

  test("g hides and shows the grid", async () => {
    const root = store()
    const { renderer, mockInput, captureCharFrame, flush } = await testRender(
      <BlueprintEditor root={root} name="circuit" theme={theme} onClose={() => {}} />,
      { width: 120, height: 30 },
    )
    await flush()
    const press = presser(mockInput, flush)
    // The drawing rows only: the status line changes with every press.
    const picture = () => captureCharFrame().split("\n").slice(0, 20).join("\n")
    const dots = (text: string) => text.match(/[⠁-⣿]/g)?.length ?? 0
    const withGrid = picture()
    await press("g")
    expect(captureCharFrame()).toContain("grid off")
    expect(dots(picture())).toBeLessThan(dots(withGrid))
    await press("g")
    expect(picture()).toBe(withGrid)
    renderer.destroy()
  })

  test("closing keeps what was drawn", async () => {
    const root = store()
    const before = readDoc(root, "circuit").entities.length
    let closed = false
    const { renderer, mockInput, flush } = await testRender(
      <BlueprintEditor root={root} name="circuit" theme={theme} onClose={() => (closed = true)} />,
      { width: 120, height: 30 },
    )
    await flush()
    const press = presser(mockInput, flush)
    await press("r")
    await press("RETURN")
    for (let i = 0; i < 3; i++) await press("ARROW_RIGHT")
    for (let i = 0; i < 3; i++) await press("ARROW_DOWN")
    await press("RETURN")
    await press("q")
    expect(closed).toBe(true)
    expect(readDoc(root, "circuit").entities).toHaveLength(before + 1)
    renderer.destroy()
  })

  describe("the file changed since the editor opened it", () => {
    /** An open editor with one rectangle drawn in it and not saved yet. */
    async function drawing(root: string) {
      const closed = { value: false }
      const ui = await testRender(
        <BlueprintEditor root={root} name="circuit" theme={theme} onClose={() => (closed.value = true)} />,
        { width: 120, height: 30 },
      )
      await ui.flush()
      const press = presser(ui.mockInput, ui.flush)
      const rect = async () => {
        await press("r")
        await press("RETURN")
        for (let i = 0; i < 3; i++) await press("ARROW_RIGHT")
        await press("ARROW_DOWN")
        await press("RETURN")
      }
      await rect()
      return { ...ui, press, rect, closed }
    }
    const elsewhere = (root: string, ...ops: Op[]) =>
      writeDoc(root, "circuit", applyOps(readDoc(root, "circuit"), ops).doc, "table")
    const stroke: Op = { op: "add", entity: { type: "circle", c: [100, 100], r: 5 } }

    test("saving keeps both drawings, and the next save builds on them", async () => {
      const root = store()
      const before = readDoc(root, "circuit").entities.length
      const { renderer, press, rect, captureCharFrame } = await drawing(root)
      elsewhere(root, stroke)
      await press("w")
      expect(captureCharFrame()).toContain("merged")
      const added = () => readDoc(root, "circuit").entities.filter((entity) => /^e\d/.test(entity.id!))
      expect(added().map((entity) => entity.type).sort()).toEqual(["circle", "rect"])
      await rect()
      await press("w")
      expect(added().map((entity) => entity.type).sort()).toEqual(["circle", "rect", "rect"])
      const ids = readDoc(root, "circuit").entities.map((entity) => entity.id)
      expect(ids).toHaveLength(before + 3)
      expect(new Set(ids).size).toBe(ids.length)
      renderer.destroy()
    })

    test("closing keeps both too", async () => {
      const root = store()
      const { renderer, press, closed } = await drawing(root)
      elsewhere(root, stroke)
      await press("q")
      expect(closed.value).toBe(true)
      // By id: the lamp in the fixture has a circle of its own.
      const added = readDoc(root, "circuit").entities.filter((entity) => /^e\d/.test(entity.id!))
      expect(added.map((entity) => entity.type).sort()).toEqual(["circle", "rect"])
      renderer.destroy()
    })

    test("a broken file is not overwritten, and a deleted one is saved again", async () => {
      const root = store()
      const { renderer, press, captureCharFrame } = await drawing(root)
      const file = join(root, "circuit.blueprint.json")
      writeFileSync(file, '{ "schema": 1, "entit')
      await press("w")
      expect(captureCharFrame()).toContain("1 unsaved")
      expect(readFileSync(file, "utf8")).toBe('{ "schema": 1, "entit')
      rmSync(file)
      await press("w")
      expect(readDoc(root, "circuit").entities.some((entity) => entity.type === "rect")).toBe(true)
      renderer.destroy()
    })
  })

  test("f without a paired cloud says how to pair instead of failing", async () => {
    const root = store()
    const { renderer, mockInput, captureCharFrame, flush } = await testRender(
      <BlueprintEditor root={root} name="circuit" theme={theme} onClose={() => {}} />,
      { width: 120, height: 30 },
    )
    await flush()
    await presser(mockInput, flush)("f")
    expect(captureCharFrame()).toContain("jarvis pair")
    renderer.destroy()
  })

  test("h draws a thread: one spot for the front view, two for the side, one undo each", async () => {
    const root = store()
    const before = readDoc(root, "circuit").entities.length
    const { renderer, mockInput, captureCharFrame, flush } = await testRender(
      <BlueprintEditor root={root} name="circuit" theme={theme} onClose={() => {}} />,
      { width: 120, height: 40 },
    )
    await flush()
    const press = presser(mockInput, flush)
    await press("h")
    expect(captureCharFrame()).toContain("M6 hole")
    await press("]")
    await press("o")
    expect(captureCharFrame()).toContain("M8 hole, through")
    await press("RETURN")
    await press("RETURN")
    expect(captureCharFrame()).toContain("1 unsaved")
    await press("k")
    expect(captureCharFrame()).toContain("M8 rod")
    await press("RETURN")
    for (let i = 0; i < 4; i++) await press("ARROW_RIGHT")
    await press("RETURN")
    await press("w")
    const labels = readDoc(root, "circuit").entities.flatMap((e) => (e.type === "text" ? [e.text] : []))
    expect(labels).toContain("M8 threaded hole, all the way through")
    expect(labels).toContain("M8 thread, 10.16 mm long")

    // One keypress on any line of it takes the whole thread.
    await press("v")
    await press("RETURN")
    await press("x")
    await press("w")
    const left = readDoc(root, "circuit").entities
    expect(left.length).toBeGreaterThanOrEqual(before)
    expect(new Set(left.flatMap((e) => /^thread-\d+-/.exec(e.id!)?.[0] ?? [])).size).toBe(1)
    renderer.destroy()
  })

  test("draws a rectangle, undoes it, redoes it, and saves it to git", async () => {
    const root = store()
    const before = readDoc(root, "circuit").entities.length
    const { renderer, mockInput, captureCharFrame, flush } = await testRender(
      <BlueprintEditor root={root} name="circuit" theme={theme} onClose={() => {}} />,
      { width: 120, height: 30 },
    )
    await flush()

    const press = presser(mockInput, flush)

    await press("r") // rectangle tool
    await press("RETURN") // first corner at the cursor
    await press("ARROW_RIGHT")
    await press("ARROW_RIGHT")
    await press("ARROW_DOWN")
    await press("RETURN") // second corner
    expect(captureCharFrame()).toContain("1 unsaved")

    await press("u")
    expect(captureCharFrame()).toContain("saved")
    await press("r", { ctrl: true })
    expect(captureCharFrame()).toContain("1 unsaved")

    await press("w")
    expect(readDoc(root, "circuit").entities).toHaveLength(before + 1)
    expect(captureCharFrame()).toContain("saved")
    renderer.destroy()
  })

  test("places a symbol, which records a part the way the agent's placement does", async () => {
    const root = store()
    const { renderer, mockInput, captureCharFrame, flush } = await testRender(
      <BlueprintEditor root={root} name="circuit" theme={theme} onClose={() => {}} />,
      { width: 120, height: 30 },
    )
    await flush()
    const press = presser(mockInput, flush)

    await press("s")
    expect(captureCharFrame()).toContain("symbol:")
    for (const letter of "capacitor") await press(letter)
    expect(captureCharFrame()).toContain("electrical/capacitor")
    await press("RETURN")
    await press("w")

    const saved = readDoc(root, "circuit")
    expect(saved.parts).toHaveLength(3)
    expect(saved.parts.at(-1)!.symbol).toContain("capacitor")
    // The record survives serialization, so the web editor sees the same part.
    expect(parseDoc(JSON.stringify(saved)).parts).toHaveLength(3)
    renderer.destroy()
  })

  test("wires two ports with no coordinate typed by anyone", async () => {
    const root = store()
    const { renderer, mockInput, captureCharFrame, flush } = await testRender(
      <BlueprintEditor root={root} name="circuit" theme={theme} onClose={() => {}} />,
      { width: 120, height: 30 },
    )
    await flush()
    const press = presser(mockInput, flush)

    await press("n")
    expect(captureCharFrame()).toContain("press enter")
    // The cursor starts at the origin, so the nearest port is R1's — enter takes it, and
    // enter again takes whatever is nearest after that.
    await press("RETURN")
    expect(captureCharFrame()).toMatch(/from R1\.\d/)
    for (let i = 0; i < 20; i += 1) await press("ARROW_RIGHT")
    for (let i = 0; i < 20; i += 1) await press("ARROW_DOWN")
    await press("RETURN")
    await press("w")

    const saved = readDoc(root, "circuit")
    const wires = saved.entities.filter((entity) => /^w\d+$/.test(entity.id ?? ""))
    expect(wires.length).toBeGreaterThan(1)
    renderer.destroy()
  })

  test("q closes it", async () => {
    const root = store()
    let closed = false
    const { renderer, mockInput, flush } = await testRender(
      <BlueprintEditor root={root} name="circuit" theme={theme} onClose={() => (closed = true)} />,
      { width: 120, height: 30 },
    )
    await flush()
    // `q`, not escape: a bare ESC byte is held back by the key parser until it can rule
    // out an arrow-key sequence, so the harness never delivers it.
    await presser(mockInput, flush)("q")
    expect(closed).toBe(true)
    renderer.destroy()
  })
})
