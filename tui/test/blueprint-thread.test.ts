import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bbox } from "../src/blueprint/geom.ts"
import { applyOps, OpSchema, type Op } from "../src/blueprint/ops.ts"
import { renderBraille } from "../src/blueprint/render-braille.ts"
import { toSvg } from "../src/blueprint/render-svg.ts"
import { emptyDoc, parseDoc, serialize, type Entity, type Pt } from "../src/blueprint/schema.ts"
import { ensureRepo, exists, readDoc } from "../src/blueprint/store.ts"
import { blueprintThreadTool } from "../src/blueprint/thread-tool.ts"
import { hatch, parseThread, THREAD_SIZES, threadFrom, wholeThreads } from "../src/blueprint/thread.ts"
import { constantAsker, PermissionGate } from "../src/permission.ts"
import type { ToolContext } from "../src/tools/context.ts"

const thread = (extra: Partial<Extract<Op, { op: "thread" }>> = {}): Op =>
  OpSchema.parse({ op: "thread", kind: "internal", size: "M6", at: [50, 50], ...extra })
const draw = (...ops: Op[]) => applyOps(emptyDoc("sheet"), ops).doc
const circles = (entities: Entity[]) => entities.filter((e) => e.type === "circle")
const label = (entities: Entity[]) => entities.flatMap((e) => (e.type === "text" ? [e.text] : []))

describe("thread sizes", () => {
  test("coarse and fine pitches, however they are typed", () => {
    expect(parseThread("M6")).toEqual({ name: "M6", d: 6, pitch: 1 })
    expect(parseThread(" m10 × 1.25 ")).toEqual({ name: "M10x1.25", d: 10, pitch: 1.25 })
    for (const size of THREAD_SIZES) expect(parseThread(size), size).toBeDefined()
  })

  test("nonsense is refused, not guessed", () => {
    for (const size of ["", "6", "M7", "M6x9", "M0", "1/4-20"]) expect(parseThread(size), size).toBeUndefined()
    expect(() => draw(thread({ size: "M7" }))).toThrow("cannot read thread size")
    // Long runs of spaces used to make the pattern quadratic (CodeQL js/polynomial-redos).
    expect(parseThread(`M6${" ".repeat(200_000)}y`)).toBeUndefined()
  })
})

describe("thread op", () => {
  test("end-on: a hole and a rod are opposites", () => {
    const hole = draw(thread()).entities
    const rod = draw(thread({ kind: "external" })).entities
    const arc = (entities: Entity[]) => entities.find((e) => e.type === "arc")!
    // ISO 6410-1: the full circle is the crest, inside the arc for a hole, outside for a rod.
    expect(circles(hole)[0]!.r).toBeLessThan(3)
    expect(arc(hole)).toMatchObject({ r: 3, a0: 0, a1: 270 })
    expect(circles(rod)[0]!.r).toBe(3)
    expect((arc(rod) as { r: number }).r).toBeLessThan(3)
  })

  test("the label says it in words", () => {
    expect(label(draw(thread({ depth: 12 })).entities)).toEqual(["M6 threaded hole, 12 mm deep"])
    expect(label(draw(thread({ through: true })).entities)).toEqual(["M6 threaded hole, all the way through"])
    expect(label(draw(thread({ to: [50, 62] })).entities)).toEqual(["M6 threaded hole, 12 mm deep"])
    expect(label(draw(thread({ kind: "external", to: [70, 50] })).entities)).toEqual(["M6 thread, 20 mm long"])
    expect(label(draw(thread({ also: [[70, 50], [90, 50]] })).entities)).toEqual(["3 × M6 threaded holes"])
    expect(label(draw(thread({ label: "" })).entities)).toEqual([])
  })

  test("cut open, the hatching stays out of the hole", () => {
    const { entities } = draw(thread({ to: [50, 62], label: "" }))
    const cut = entities.find((e) => e.type === "path")!
    if (cut.type !== "path") throw new Error("no hatch")
    const xs = cut.d.flatMap((c) => (c[0] === "M" || c[0] === "L" ? [[c[1], c[2]]] : []))
    expect(xs.length).toBeGreaterThan(10)
    for (const [x, y] of xs) if (y! < 62) expect(Math.abs(x! - 50)).toBeGreaterThan(2.2)
  })

  test("any direction gives the same thread, turned", () => {
    const size = (to: Pt) => {
      const [x0, y0, x1, y1] = bbox(draw(thread({ to, label: "" })).entities)!
      return [x1 - x0, y1 - y0].map((n) => Math.round(n * 10) / 10)
    }
    expect(size([50, 70])).toEqual(size([50, 30]))
    expect(size([70, 50])).toEqual(size([50, 70]).reverse())
  })

  test("sizes are millimetres whatever the sheet is drawn in", () => {
    const inches = applyOps(emptyDoc("in", [0, 0, 11, 8.5], "in"), [thread({ kind: "external", at: [2, 2] })]).doc
    expect(circles(inches.entities)[0]!.r).toBeCloseTo(3 / 25.4, 4)
  })

  test("the label stays on the sheet and off the thread, in every corner", () => {
    for (const at of [[10, 5], [290, 5], [10, 200], [290, 200]] as Pt[]) {
      const { entities } = draw(thread({ at, depth: 12 }))
      const [x0, y0, x1, y1] = bbox(entities.filter((e) => e.type === "text"))!
      const hole = bbox(entities.filter((e) => e.type !== "text"))!
      expect(x0 >= 0 && y0 >= 0 && x1 <= 297 && y1 <= 210, String(at)).toBe(true)
      expect(y1 <= hole[1] || y0 >= hole[3], String(at)).toBe(true)
    }
  })

  test("bad input fails with a reason and changes nothing", () => {
    expect(() => draw(thread({ to: [50, 50] }))).toThrow("no length")
    expect(() => draw(thread({ to: [50, 60], also: [[1, 1]] }))).toThrow("`also`")
    expect(() => draw(thread({ layer: "nope" }))).toThrow("no such layer")
  })

  test("saves, reloads and renders with nothing but the entity types that already existed", () => {
    const doc = draw(thread(), thread({ to: [50, 80] }), thread({ kind: "external", at: [100, 50], to: [140, 50] }))
    const text = serialize(doc)
    expect(serialize(parseDoc(text))).toBe(text)
    expect(doc.parts).toEqual([])
    expect(toSvg(doc)).toContain("M6 thread, 40 mm long")
    expect(renderBraille(doc, { cols: 80, rows: 30 }).length).toBeGreaterThan(0)
    expect(new Set(doc.entities.map((e) => e.id)).size).toBe(doc.entities.length)
  })

  test("ids are never handed out twice, and arrange leaves a thread where it is", () => {
    const first = draw(thread())
    const gone = applyOps(first, [{ op: "delete", ids: first.entities.map((e) => e.id!) }]).doc
    const again = applyOps(gone, [thread()]).doc
    expect(again.entities[0]!.id).not.toBe(first.entities[0]!.id)
    expect(applyOps(first, [{ op: "arrange" }]).doc.entities).toEqual(first.entities)
  })

  test("picking one line of a thread picks the whole thread and nothing else", () => {
    const doc = draw({ op: "add", entity: { type: "circle", c: [10, 10], r: 5 } }, thread(), thread({ at: [80, 50] }))
    const [, a] = doc.entities
    const picked = wholeThreads(doc, [a!.id!])
    expect(picked).toHaveLength(5)
    expect(wholeThreads(doc, ["e1"])).toEqual(["e1"])
  })

  test("a click is the front view and a drag the side view, on any sheet", () => {
    const m6 = { kind: "internal", size: "M6", depth: 12 } as const
    expect(threadFrom(m6, [0, 0], [1, 1], "mm")).toEqual({ ...m6, at: [0, 0] })
    expect(threadFrom(m6, [0, 0], [0, 20], "mm")).toEqual({ kind: "internal", size: "M6", at: [0, 0], to: [0, 20] })
    expect(threadFrom(m6, [0, 0], [0, 1], "in").to).toEqual([0, 1])
    // `through` is about holes; switching the kind must not leave it behind on a rod.
    expect(threadFrom({ kind: "external", size: "M6", through: true }, [0, 0], [0, 0], "mm").through).toBeUndefined()
  })

  test("a very long thread does not mean endless hatching", () => {
    const { entities } = draw(thread({ size: "M2", to: [50, 1e6] }))
    for (const e of entities) if (e.type === "path") expect(e.d.length).toBeLessThan(5000)
  })
})

test("hatching skips a hole in the middle", () => {
  const square = (r: number): Pt[] => [[-r, -r], [r, -r], [r, r], [-r, r]]
  for (const c of hatch([square(10), square(4)], 1)) {
    const [, x, y] = c as ["M", number, number]
    expect(Math.max(Math.abs(x), Math.abs(y))).toBeGreaterThan(3.99)
  }
})

describe("blueprint_thread", () => {
  const setup = (allow: boolean) => {
    const root = mkdtempSync(join(tmpdir(), "jarvis-thread-"))
    ensureRepo(root)
    const ctx = {
      cwd: root,
      worktree: root,
      blueprints: root,
      gate: new PermissionGate(allow ? {} : { blueprint_thread: "deny" }, constantAsker(allow)),
      read: new Map<string, number>(),
      depth: 0,
      agent: "build",
      sessionID: "test",
    } satisfies ToolContext
    const tool = blueprintThreadTool(ctx, root) as unknown as {
      execute: (input: unknown, options: unknown) => Promise<string>
    }
    return { root, run: (input: unknown) => tool.execute(input, {}) }
  }

  test("draws, commits and says what it drew", async () => {
    const { root, run } = setup(true)
    const out = await run({ name: "bracket", kind: "internal", size: "M6", view: "front", at: [20, 20], also: [[60, 20]], depth: 12 })
    expect(out).toContain("2 × M6 threaded holes, 12 mm deep")
    expect(circles(readDoc(root, "bracket").entities)).toHaveLength(2)
  })

  test("a side view needs a length and points down by itself", async () => {
    const { root, run } = setup(true)
    const side = { name: "bracket", kind: "internal", size: "M6", view: "side", at: [20, 20] }
    await expect(run(side)).rejects.toThrow("needs `depth`")
    expect(await run({ ...side, depth: 12 })).toContain("M6 threaded hole, 12 mm deep")
    const { entities } = readDoc(root, "bracket")
    expect(circles(entities)).toHaveLength(0)
    expect(entities.some((e) => e.type === "path")).toBe(true)
  })

  test("a denied or impossible thread leaves nothing on disk", async () => {
    const denied = setup(false)
    await expect(denied.run({ name: "bracket", kind: "internal", size: "M6", view: "front", at: [20, 20] })).rejects.toThrow()
    const { root, run } = setup(true)
    await expect(run({ name: "bracket", kind: "internal", size: "M7", view: "front", at: [20, 20] })).rejects.toThrow("M6x0.75")
    expect(exists(denied.root, "bracket")).toBe(false)
    expect(exists(root, "bracket")).toBe(false)
  })
})
