import { beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DocDiff } from "../src/blueprint/diff.ts"
import { applyOps, type Op } from "../src/blueprint/ops.ts"
import { emptyDoc, serialize, type Entity } from "../src/blueprint/schema.ts"
import { deleteDoc, history, readDoc, writeDoc } from "../src/blueprint/store.ts"
import { ConfigSchema } from "../src/config/config.ts"
import { calibrate, saveCalibration } from "../src/pi/calibration.ts"
import { runPi } from "../src/pi/index.ts"
import { LiveDoc } from "../src/pi/live-doc.ts"

const line: Entity = { type: "line", a: [10, 10], b: [60, 10] }
const circle: Op = { op: "add", entity: { type: "circle", c: [100, 100], r: 20 } }

let root = ""
/** What the agent does from its own process: read the file, apply, write it back. */
const agent = (...ops: Op[]) => writeDoc(root, "sketch", applyOps(readDoc(root, "sketch"), ops).doc, "agent")
const types = () => readDoc(root, "sketch").entities.map((entity) => entity.type)

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jarvis-live-"))
  writeDoc(root, "sketch", emptyDoc("sketch"), "create")
})

describe("LiveDoc", () => {
  test("a stroke keeps an edit made since the drawing was loaded", () => {
    const live = new LiveDoc(root, "sketch")
    agent(circle)
    live.commit(() => line)
    const { entities } = readDoc(root, "sketch")
    expect(entities.map((entity) => entity.type)).toEqual(["circle", "line"])
    expect(new Set(entities.map((entity) => entity.id)).size).toBe(2)
  })

  test("undo removes only what was drawn here, newest first", () => {
    const live = new LiveDoc(root, "sketch")
    live.commit(() => line)
    live.commit(() => ({ type: "rect", at: [0, 0], w: 5, h: 5 }))
    agent(circle)
    expect(live.undo()?.type).toBe("rect")
    expect(types()).toEqual(["line", "circle"])
    expect(live.undo()?.type).toBe("line")
    expect(live.undo()).toBeUndefined()
    expect(types()).toEqual(["circle"])
  })

  test("undo skips a stroke the agent already deleted", () => {
    const live = new LiveDoc(root, "sketch")
    live.commit(() => line)
    live.commit(() => ({ type: "rect", at: [0, 0], w: 5, h: 5 }))
    agent({ op: "delete", ids: ["e2"] })
    expect(live.undo()?.type).toBe("line")
  })

  test("refresh reports what changed once, and never its own strokes", () => {
    const seen: DocDiff[] = []
    const live = new LiveDoc(root, "sketch", (diff) => seen.push(diff))
    live.commit(() => line)
    live.refresh()
    expect(seen).toHaveLength(0)
    agent(circle)
    live.refresh()
    live.refresh()
    expect(seen).toHaveLength(1)
    expect(seen[0]!.counts).toMatchObject({ added: 1, modified: 0, removed: 0 })
  })

  test("a broken file is refused, not overwritten, and picked up again once fixed", () => {
    const live = new LiveDoc(root, "sketch")
    live.commit(() => line)
    const file = join(root, "sketch.blueprint.json")
    const good = readDoc(root, "sketch")
    writeFileSync(file, '{ "schema": 1, "entit')
    expect(() => live.refresh()).toThrow()
    expect(() => live.commit(() => line)).toThrow()
    expect(live.doc.entities).toHaveLength(1)
    writeDoc(root, "sketch", applyOps(good, [circle]).doc, "fixed")
    live.refresh()
    expect(live.doc.entities).toHaveLength(2)
  })

  test("a deleted blueprint stays on the table, and the next stroke saves it again", () => {
    const live = new LiveDoc(root, "sketch")
    live.commit(() => line)
    deleteDoc(root, "sketch")
    live.refresh()
    expect(live.doc.entities).toHaveLength(1)
    live.commit(() => line)
    expect(types()).toEqual(["line", "line"])
  })

  test("undo leaves alone a shape that took over the id of a lost stroke", () => {
    const stale = readDoc(root, "sketch")
    const live = new LiveDoc(root, "sketch")
    live.commit(() => line)
    // Someone who opened the drawing before the stroke saves over it. Their shape is e1 too.
    writeDoc(root, "sketch", applyOps(stale, [circle]).doc, "stale save")
    expect(live.undo()).toBeUndefined()
    expect(types()).toEqual(["circle"])
  })

  test("undo still removes a stroke the agent moved", () => {
    const live = new LiveDoc(root, "sketch")
    live.commit(() => line)
    agent({ op: "move", ids: ["e1"], by: [5, 5] })
    expect(live.undo()?.type).toBe("line")
  })

  test("an edit that lands while git is committing the stroke is the only foreign one", () => {
    const seen: DocDiff[] = []
    const live = new LiveDoc(root, "sketch", (diff) => seen.push(diff))
    const after = join(root, "after.json")
    const rect: Entity = { type: "rect", at: [0, 0], w: 5, h: 5 }
    live.commit(() => line)
    const next = applyOps(applyOps(live.doc, [{ op: "add", entity: rect }]).doc, [circle]).doc
    writeFileSync(after, serialize(next))
    const hook = join(root, ".git", "hooks", "post-commit")
    mkdirSync(join(root, ".git", "hooks"), { recursive: true })
    writeFileSync(hook, `#!/bin/sh\ncp "${after}" "${join(root, "sketch.blueprint.json")}"\n`, { mode: 0o755 })
    live.commit(() => rect)
    rmSync(hook)
    live.refresh()
    expect(seen.map((diff) => diff.counts.added)).toEqual([1])
    expect(live.undo()?.type).toBe("rect")
    expect(types()).toEqual(["line", "circle"])
  })

  test("undo leaves a new blueprint of the same name alone", () => {
    const live = new LiveDoc(root, "sketch")
    live.commit(() => line)
    deleteDoc(root, "sketch")
    writeDoc(root, "sketch", applyOps(emptyDoc("sketch"), [circle]).doc, "create")
    expect(live.undo()).toBeUndefined()
    expect(types()).toEqual(["circle"])
  })
})

describe("a busy store", () => {
  const lock = () => join(root, ".git", "index.lock")

  test("waits for the other process to let go of git", async () => {
    writeFileSync(lock(), "")
    // Another process, because the retry blocks this one.
    const other = Bun.spawn(["sh", "-c", 'sleep 0.2; rm "$0"', lock()])
    new LiveDoc(root, "sketch").commit(() => line)
    await other.exited
    expect(history(root, "sketch")[0]!.message).toContain("add line")
  })

  test("a lock that never goes away still leaves the stroke in the file, once", () => {
    const live = new LiveDoc(root, "sketch")
    writeFileSync(lock(), "")
    expect(() => live.commit(() => line)).toThrow(/index\.lock/)
    rmSync(lock())
    live.commit(() => ({ type: "rect", at: [0, 0], w: 5, h: 5 }))
    expect(types()).toEqual(["line", "rect"])
    expect(live.undo()?.type).toBe("rect")
    expect(live.undo()?.type).toBe("line")
  })
})

/** The daemon itself, with the scripted hand it ships with and a fast camera. */
test("jarvis pi: a circle added mid-stroke survives the stroke and is highlighted", async () => {
  const camera = { width: 640, height: 480, fps: 60 }
  const corners: [number, number][] = [[120, 120], [520, 120], [520, 360], [120, 360]]
  const result = calibrate(corners, camera, { width: 297, height: 210 }, "2026-12-23T00:00:00Z")
  if (!("calibration" in result)) throw new Error("calibration failed")
  saveCalibration(result.calibration)

  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = probe.port!
  probe.stop(true)

  const config = ConfigSchema.parse({ blueprint: { dir: root } })
  const running = runPi({ config, blueprint: "sketch", port, source: "script", camera })

  type Message = { type: string; text?: string; points?: number[]; scene?: { shapes: { changed?: boolean }[] } }
  const scenes: { changed?: boolean }[][] = []
  const statuses: string[] = []
  let edited = false
  const socket = new WebSocket(`ws://localhost:${port}/live`)
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as Message
    if (message.type === "status") statuses.push(message.text!)
    if (message.type === "scene") scenes.push(message.scene!.shapes)
    if (!edited && message.type === "stroke" && message.points!.length > 20) {
      edited = true
      agent(circle, { op: "setView", viewBox: [0, 0, 400, 300] })
    }
  }
  await running

  expect(edited).toBe(true)
  const { entities } = readDoc(root, "sketch")
  expect(entities.map((entity) => entity.type)).toEqual(["circle", "rect"])
  expect(new Set(entities.map((entity) => entity.id)).size).toBe(2)
  // Not shown while the pen was down, then the circle lit up and the stroke did not.
  expect(scenes[0]).toHaveLength(0)
  expect(scenes[1]!.map((shape) => shape.changed)).toEqual([true])
  expect(scenes.at(-1)!.map((shape) => shape.changed ?? false)).toEqual([true, false])
  // The agent also resized the sheet; the stroke's own message must not hide that.
  expect(statuses.at(-1)).toContain("sheet size changed")
}, 15_000)
