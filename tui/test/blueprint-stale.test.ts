import { beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { applyOps, type Op } from "../src/blueprint/ops.ts"
import { emptyDoc } from "../src/blueprint/schema.ts"
import { readDoc, writeDoc } from "../src/blueprint/store.ts"
import { blueprintTools } from "../src/blueprint/tools.ts"
import { PermissionGate } from "../src/permission.ts"
import type { ToolContext } from "../src/tools/context.ts"

/** Tools that wait at a permission prompt while somebody else edits the same drawing. */

const stroke: Op = { op: "add", entity: { type: "circle", c: [100, 100], r: 20 } }

let root = ""
const table = (...ops: Op[]) => writeDoc(root, "sketch", applyOps(readDoc(root, "sketch"), ops).doc, "table")
const entities = () => readDoc(root, "sketch").entities

/** Runs one tool under an `ask` rule; `during` happens while the prompt is open. */
async function approve(name: "blueprint_edit" | "blueprint_symbol" | "blueprint_thread", input: unknown, during: () => void) {
  const ctx = {
    cwd: root,
    worktree: root,
    blueprints: root,
    gate: new PermissionGate({ [name]: "ask" }, async () => {
      during()
      return "once"
    }),
    read: new Map<string, number>(),
    depth: 0,
    agent: "build",
    sessionID: "test",
  } satisfies ToolContext
  const tool = blueprintTools(ctx, root)[name] as unknown as { execute: (i: unknown, o: unknown) => Promise<string> }
  return tool.execute(input, {})
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jarvis-stale-"))
  writeDoc(root, "sketch", applyOps(emptyDoc("sketch"), [{ op: "add", entity: { type: "line", a: [0, 0], b: [9, 0] } }]).doc, "create")
})

describe("an edit approved after somebody else's stroke keeps both", () => {
  test("blueprint_edit", async () => {
    const out = await approve(
      "blueprint_edit",
      { name: "sketch", ops: [{ op: "add", entity: { type: "rect", at: [5, 5], w: 4, h: 4 } }] },
      () => table(stroke),
    )
    expect(entities().map((entity) => [entity.id, entity.type])).toEqual([["e1", "line"], ["e2", "circle"], ["e3", "rect"]])
    // The reply names the id the shape really got, and does not claim the stroke.
    expect(out).toContain("1 added (+e3)")
  })

  test("blueprint_symbol", async () => {
    const out = await approve(
      "blueprint_symbol",
      { action: "place", name: "sketch", symbol: "electrical/resistor", at: [30, 30], label: "R1" },
      () => table(stroke, { op: "place", symbol: "electrical/lamp", at: [150, 150], label: "L1" }),
    )
    expect(entities().some((entity) => entity.type === "circle" && entity.id === "e2")).toBe(true)
    expect(readDoc(root, "sketch").parts.map((part) => part.ref)).toEqual(["L1", "R1"])
    expect(out).toContain("connect with R1.1..R1.2")
  })

  test("blueprint_thread", async () => {
    await approve(
      "blueprint_thread",
      { name: "sketch", kind: "internal", size: "M6", view: "front", at: [40, 40] },
      () => table(stroke),
    )
    expect(entities().some((entity) => entity.id === "e2")).toBe(true)
    expect(entities().some((entity) => entity.id?.startsWith("thread-"))).toBe(true)
  })

  test("an edit that no longer applies is refused and changes nothing", async () => {
    const edit = approve("blueprint_edit", { name: "sketch", ops: [{ op: "move", ids: ["e1"], by: [1, 1] }] }, () =>
      table(stroke, { op: "delete", ids: ["e1"] }),
    )
    await expect(edit).rejects.toThrow("no such entity: e1")
    expect(entities().map((entity) => entity.type)).toEqual(["circle"])
  })
})
