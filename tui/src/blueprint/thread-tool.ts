import { tool } from "ai"
import { z } from "zod"
import { ToolError, type ToolContext } from "../tools/context.ts"
import { OpSchema, type Op } from "./ops.ts"
import { serialize } from "./schema.ts"
import { planEdit, safeName, writeDoc } from "./store.ts"

/**
 * One `thread` op with a name in front. A tool of its own, although `blueprint_edit` takes the
 * same op, because a model asked for "an M6 thread" looks for a tool that says thread, and
 * otherwise draws two circles by hand and calls it done.
 */
const fields = OpSchema.options.find((option) => option.shape.op.value === "thread") as Extract<
  (typeof OpSchema.options)[number],
  { shape: { size: unknown } }
>

export const blueprintThreadTool = (ctx: ToolContext, root: string) =>
  tool({
    description: [
      "Draw a screw thread on a blueprint the standard way (ISO 6410-1): a threaded hole or a threaded rod, metric M2 to M24 or any size with its pitch.",
      "Use it whenever a part has a thread, a tapped hole, a bolt or a threaded insert; never draw one out of plain circles, which read as smooth holes.",
      'Set `view` to "front" to look straight at the end, or to "side" to see its length: there a hole is drawn cut open with the material hatched, so it is clear what is empty.',
      "For a hole that matters, draw both, in two calls: the front view on the part, and the side view beside it.",
      "Several identical front views go in one call with `also`. A label in plain words is added for you.",
      "It draws only the thread: smooth clearance holes are a `circle`. Sizes are real millimetres whatever the drawing's units.",
    ].join(" "),
    // `view` is asked for outright, where the op infers it from `to`: a model that wanted the cut
    // view left the optional `to` out and got the wrong drawing without an error. Listed in the
    // order a model writes them, for the reason given at `FlatEntitySchema`.
    inputSchema: z.object({
      name: z.string().describe("Blueprint to draw on; created if it does not exist"),
      kind: fields.shape.kind,
      size: fields.shape.size,
      view: z.enum(["front", "side"]).describe("front = looking at the end; side = along its length, a hole cut open"),
      at: fields.shape.at.describe("Centre of the thread in a front view; where it starts in a side view"),
      depth: z.number().positive().optional().describe("Threaded depth or length. A side view needs this or `to`"),
      to: fields.shape.to.describe("Side view only: where the thread ends, to point it any way but straight down"),
      also: fields.shape.also,
      through: fields.shape.through,
      layer: fields.shape.layer,
      label: fields.shape.label,
      message: z.string().optional().describe("Commit message"),
    }),
    execute: async ({ name, message, view, to, ...thread }) => {
      const { at, depth } = thread
      const end = view === "front" ? undefined : (to ?? (depth ? ([at[0], at[1] + depth] as [number, number]) : undefined))
      if (view === "side" && !end) throw new ToolError("a side view needs `depth`, or `to` for where the thread ends")
      const safe = safeName(name)
      const op: Op = { op: "thread", ...thread, ...(end ? { to: end } : {}) }
      // Applied before asking, as `blueprint_edit` does: a thread that cannot be drawn should
      // never reach the permission prompt.
      const asked = planEdit(root, safe, [op])
      await ctx.gate.check({
        tool: "blueprint_thread",
        title: `draw ${thread.size} thread on ${safe}`,
        detail: serialize(asked.doc),
        subject: safe,
      })
      const { before: doc, doc: next, summary } = planEdit(root, safe, [op])
      const sha = writeDoc(root, safe, next, message ?? summary)
      const had = new Set(doc.entities.map((entity) => entity.id))
      const added = next.entities.filter((entity) => !had.has(entity.id))
      const label = added.find((entity) => entity.type === "text")
      return [
        `${safe} ${sha}: drew ${label?.type === "text" ? `"${label.text}"` : `${thread.size} thread`}`,
        `ids: ${added.map((entity) => entity.id).join(", ")} (move or delete them together)`,
      ].join("\n")
    },
  })
