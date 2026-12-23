import { z } from "zod"
import { apply, bbox, compose, rotate, scale, transform, translate, type Mat } from "./geom.ts"
import { arrangeParts } from "./arrange.ts"
import { placeSymbol, prefixFor, refIn } from "./place.ts"
import { autowireOps, wiredPairs } from "./autowire.ts"
import { placeLabelOps } from "./labels.ts"
import { dirAt, junctionOps, obstaclesFor, portAt, refOf, rerouteOps, routeWire, wireSegments } from "./route.ts"
import { threadEntities } from "./thread.ts"
import { findSymbol } from "./symbols/index.ts"
import {
  BlueprintError,
  EntitySchema,
  LayerSchema,
  seqOf,
  type BlueprintDoc,
  type Entity,
  type Part,
  type Pt,
} from "./schema.ts"

const point = z.tuple([z.number(), z.number()])
const ids = z.array(z.string()).min(1).describe("Entity ids to act on")

/**
 * Every field any entity type can carry, all optional. `type` is deliberately absent:
 * changing an entity's kind in place would silently strip the fields the old kind owned,
 * so that is a delete plus an add.
 */
const PatchSchema = z.object({
  layer: z.string().optional(),
  a: point.optional(),
  b: point.optional(),
  c: point.optional(),
  r: z.number().positive().optional(),
  a0: z.number().optional(),
  a1: z.number().optional(),
  at: point.optional(),
  w: z.number().optional(),
  h: z.number().optional(),
  rx: z.number().nonnegative().optional(),
  pts: z.array(point).min(2).optional(),
  closed: z.boolean().optional(),
  text: z.string().optional(),
  size: z.number().positive().optional(),
  angle: z.number().optional(),
  offset: z.number().optional(),
  label: z.string().optional(),
  stroke: z.string().optional(),
  width: z.number().positive().optional(),
  dash: z.enum(["solid", "dashed", "dotted"]).optional(),
})

/**
 * The `add` payload as the model sees it: `type` plus every entity field, all optional.
 * `EntitySchema` is an eight-variant union, and nesting it inside this ten-variant one gave
 * `blueprint_edit` a 7.6 KB input schema seventeen levels deep — two unions a model has to
 * pick through in one call, which mid-sized models miss and Groq turns into a hard
 * `failed_generation`. Flat here, narrowed by `EntitySchema.safeParse` in `applyOps`, so
 * nothing downstream ever sees an entity that has not been validated. Same trade the symbol
 * tool already makes for its `placements` array.
 */
// Field order is part of the contract. Some model servers decode tool calls against the schema
// and only allow the properties in the order listed, so anything listed before `type` cannot be
// sent once `type` has been written, and `type` is what a model writes first.
const { layer, stroke, width, dash, ...geometry } = PatchSchema.shape
const FlatEntitySchema = z.object({
  type: z
    .enum(["line", "polyline", "rect", "circle", "arc", "path", "text", "dimension"])
    .describe(
      "Each type needs exactly these fields: line a,b; polyline pts (closed?); rect at (top-left corner),w,h (rx?); circle c,r (a smooth hole; for a threaded or tapped one use op \"thread\" instead); arc c,r,a0,a1 (degrees clockwise); path d; text at,text (size?,angle?); dimension a,b (offset?,label?)",
    ),
  id: z.string().optional(),
  ...geometry,
  /** `pathCommand` is a five-variant union of differently shaped tuples — the deepest thing
   *  in the whole schema, and the reason this one field is loose rather than typed here. */
  d: z
    .array(z.array(z.union([z.string(), z.number()])))
    .min(1)
    .optional()
    .describe('Only for type "path", e.g. [["M",0,0],["L",10,0],["Z"]]'),
  layer,
  stroke,
  width,
  dash,
})

export const OpSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add"), entity: FlatEntitySchema }),
  z.object({ op: z.literal("update"), id: z.string(), patch: PatchSchema }),
  z.object({ op: z.literal("delete"), ids }),
  z.object({ op: z.literal("move"), ids, by: point.describe("[dx, dy]") }),
  z.object({ op: z.literal("rotate"), ids, deg: z.number(), about: point.optional() }),
  z.object({ op: z.literal("scale"), ids, by: z.number(), about: point.optional() }),
  z.object({
    op: z.literal("restyle"),
    ids,
    stroke: z.string().optional(),
    width: z.number().positive().optional(),
    dash: z.enum(["solid", "dashed", "dotted"]).optional(),
    layer: z.string().optional(),
  }),
  z.object({ op: z.literal("addLayer"), layer: LayerSchema.partial({ id: true }) }),
  z.object({ op: z.literal("setLayer"), id: z.string(), patch: LayerSchema.partial().omit({ id: true }) }),
  z.object({ op: z.literal("setView"), viewBox: z.tuple([z.number(), z.number(), z.number(), z.number()]) }),
  /**
   * Place a library symbol. One op rather than the handful of `add`s it expands to, so the
   * placement is one undo step, the `parts` record is written by the engine rather than by
   * each caller, and a symbol dropped in the web editor is identical to one the agent placed.
   */
  z.object({
    op: z.literal("place"),
    symbol: z.string().describe('Symbol name, e.g. "resistor" or "electrical/resistor" when the bare name is ambiguous'),
    at: point.describe("Roughly where to put it; schematic symbols are snapped to the 2.54 mm grid"),
    rotate: z.number().optional().describe("Degrees clockwise about `at`, because Y points down"),
    scale: z.number().positive().optional(),
    layer: z.string().optional(),
    label: z
      .string()
      .optional()
      .describe(
        'Reference designator, e.g. "R1" — this is what `connect` addresses. May carry an annotation after a bar, ' +
          '"U1 | mA=240, V=3.3", which blueprint_check reads; the reference is the part before the bar.',
      ),
    labelOffset: point.optional(),
  }),
  /**
   * Wire two ports together. The caller names the ports; the engine works out the route,
   * so nobody has to do the trigonometry or guess a path around the other parts.
   */
  z.object({
    op: z.literal("connect"),
    from: z.string().describe('Start port as "REF.PORT", 1-based — e.g. "R1.2"'),
    to: z.string().describe('End port as "REF.PORT" — e.g. "U1.5"'),
    layer: z.string().optional(),
    label: z.string().optional().describe('Net annotation, e.g. "W1 | mm2=2.5, A=16" — read by blueprint_check'),
  }),
  /**
   * A screw thread, as one op for the reasons `place` is one: one undo step, and the same
   * geometry whether a person or the agent asked for it. See `thread.ts`.
   */
  z.object({
    op: z.literal("thread"),
    kind: z.enum(["internal", "external"]).describe("internal = threaded (tapped) hole; external = threaded rod or bolt"),
    size: z.string().max(20).describe('Metric size: "M6", or "M6x0.75" for a fine pitch'),
    at: point.describe("Centre of the thread seen end-on; with `to`, where the thread starts"),
    to: point
      .optional()
      .describe("Where the thread ends. Give it to draw the side view: a hole is cut open and hatched, a rod is drawn as it looks"),
    also: z.array(point).max(200).optional().describe("Centres of more identical end-on threads, e.g. the rest of a bolt circle; they share one label"),
    depth: z.number().positive().optional().describe("Threaded depth, for the label of an end-on view"),
    through: z.boolean().optional().describe("The hole goes all the way through"),
    layer: z.string().optional(),
    label: z.string().max(200).optional().describe('Replaces the generated label, e.g. "M6 threaded hole, 12 mm deep"; "" leaves it out'),
  }),
  /** Snap parts to the schematic grid and push apart any that overlap. */
  z.object({ op: z.literal("arrange"), refs: z.array(z.string()).optional().describe("Omitted means every part") }),
])

export type Op = z.infer<typeof OpSchema>

/** Centre of the selection, used when a rotate or scale gives no explicit pivot. */
function pivot(doc: BlueprintDoc, selected: Set<string>): Pt {
  const box = bbox(doc.entities.filter((entity) => selected.has(entity.id!)))
  return box ? [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2] : [0, 0]
}

function mapSelected(doc: BlueprintDoc, selected: Set<string>, fn: (entity: Entity) => Entity): Entity[] {
  const seen = new Set<string>()
  const next = doc.entities.map((entity) => {
    if (!selected.has(entity.id!)) return entity
    seen.add(entity.id!)
    return fn(entity)
  })
  const missing = [...selected].filter((id) => !seen.has(id))
  if (missing.length > 0) throw new BlueprintError(`no such entity: ${missing.join(", ")}`)
  return next
}

const applyMat = (doc: BlueprintDoc, selected: Set<string>, m: Mat) =>
  mapSelected(doc, selected, (entity) => ({ ...transform(entity, m), id: entity.id, layer: entity.layer }))

/** Whether a part's own entities are among the ids being transformed. */
const owns = (part: Part, selected: Set<string>) =>
  [...selected].some((id) => id.startsWith(`${part.prefix}-`))

/**
 * Moves a part's anchor and ports through the same matrix as its entities.
 *
 * Without this a `move` slides the drawn resistor across the sheet while its stored ports
 * stay behind, and the next `connect` wires to where the part used to be — silently, and
 * only visible once somebody looks at the picture. A part whose entities are only
 * partially selected is left alone: half a symbol moving is already a mistake, and
 * guessing which half the ports follow would compound it.
 */
function movePartsWith(parts: readonly Part[], selected: Set<string>, m: Mat, entities: readonly Entity[]): Part[] {
  return parts.map((part) => {
    if (!owns(part, selected)) return part
    const mine = entities.filter((entity) => entity.id?.startsWith(`${part.prefix}-`)).map((entity) => entity.id!)
    if (!mine.every((id) => selected.has(id))) return part
    return { ...part, at: apply(m, part.at), ports: part.ports.map((port) => apply(m, port)) }
  })
}

/** Human-readable tally, used as the commit message when the caller supplies none. */
function describe(counts: Map<string, number>): string {
  if (counts.size === 0) return "no changes"
  return [...counts.entries()].map(([what, n]) => (n > 1 ? `${what} ×${n}` : what)).join(", ")
}

export type OpResult = {
  doc: BlueprintDoc
  summary: string
  /**
   * Things that were done but not done well — a wire that had to cross a part because no
   * clean route existed. Not errors: the drawing is still valid, but silently shipping a
   * route that runs through a chip would be the checker's sin of passing what it could not
   * read, one layer down.
   */
  warnings: string[]
}

/**
 * Applies ops in order and returns a new document — the input is never mutated, so a
 * failure halfway through leaves the caller's copy intact and nothing partial reaches
 * disk. An unknown entity or layer id is an error, not a silent no-op: a drawing that
 * quietly ignored half its instructions is worse than one that refused them.
 *
 * The literal ops only. `applyOps` wraps this with the derived ones — see `settle`.
 */
/** Lists the ids there are: a layer added as "holes" gets the id `l1`, and callers reach for the name. */
const noLayer = (doc: BlueprintDoc, id: string) =>
  new BlueprintError(`no such layer: ${id}. Use an id: ${doc.layers.map((layer) => `${layer.id} (${layer.name})`).join(", ")}`)

/** Every bad field by name. Without the name a model has nothing to change, and sends the same call again. */
const explain = (error: z.ZodError) =>
  error.issues.map((issue) => `\`${issue.path.join(".")}\` ${issue.message.replace(/^Invalid input: /, "")}`).join("; ")

function runOps(doc: BlueprintDoc, ops: readonly Op[]): OpResult {
  let next: BlueprintDoc = { ...doc, layers: [...doc.layers], entities: [...doc.entities] }
  const counts = new Map<string, number>()
  const bump = (what: string, n = 1) => counts.set(what, (counts.get(what) ?? 0) + n)
  // Allocated from, never recomputed from the entity list — deleting the highest-numbered
  // entity must not free its id for the next `add`.
  let seq = seqOf(next)
  /** Wire ids are their own series so a route never collides with a hand-drawn entity. */
  let wires = next.entities.reduce((highest, entity) => {
    const match = /^w(\d+)$/.exec(entity.id ?? "")
    return match ? Math.max(highest, Number(match[1])) : highest
  }, 0)
  /** Net ids are their own series too, for the same reason wire ids are. */
  let nets = (next.nets ?? []).reduce((highest, net) => {
    const match = /^n(\d+)$/.exec(net.id)
    return match ? Math.max(highest, Number(match[1])) : highest
  }, 0)
  const blocked: string[] = []

  for (const op of ops) {
    switch (op.op) {
      case "add": {
        // Narrow the flat payload to a real entity here — the same safeParse `update` runs
        // below, and the only place it happens for `add`.
        const parsed = EntitySchema.safeParse(op.entity)
        if (!parsed.success) {
          throw new BlueprintError(`invalid ${op.entity.type}: ${explain(parsed.error)}`)
        }
        const entity = parsed.data
        const layer = entity.layer ?? next.layers[0]!.id
        if (!next.layers.some((existing) => existing.id === layer)) {
          throw noLayer(next, layer)
        }
        // An explicit id is how a caller stamps a symbol and then moves the whole of it in
        // the same batch. `diff` and `merge3` key on id, so a repeat would not collide
        // loudly — it would quietly lose one of the two entities in a three-way merge.
        if (entity.id && next.entities.some((existing) => existing.id === entity.id)) {
          throw new BlueprintError(`entity id already taken: ${entity.id}`)
        }
        const added = { ...entity, id: entity.id ?? `e${++seq}`, layer }
        next.entities = [...next.entities, added]
        // An explicit `e7` uses up 7 as well, or a later `add` in this batch is handed it again.
        seq = seqOf({ seq, entities: [added] })
        bump(`add ${entity.type}`)
        break
      }
      case "update": {
        const merged = mapSelected(next, new Set([op.id]), (entity) => {
          const candidate = { ...entity, ...op.patch }
          const result = EntitySchema.safeParse(candidate)
          if (!result.success) {
            throw new BlueprintError(
              `${op.id}: invalid ${entity.type} after patch — ${explain(result.error)}`,
            )
          }
          return result.data
        })
        next.entities = merged
        bump("update")
        break
      }
      case "delete": {
        const selected = new Set(op.ids)
        const kept = next.entities.filter((entity) => !selected.has(entity.id!))
        const removed = next.entities.length - kept.length
        if (removed !== selected.size) {
          const present = new Set(next.entities.map((entity) => entity.id))
          throw new BlueprintError(`no such entity: ${op.ids.filter((id) => !present.has(id)).join(", ")}`)
        }
        next.entities = kept
        // A part whose geometry has all been deleted is not a part any more. Leaving the
        // record behind would let `connect` wire to ports nothing draws.
        next.parts = next.parts.filter((part) => kept.some((entity) => entity.id?.startsWith(`${part.prefix}-`)))
        // A net whose wire has been rubbed out, or whose part has, is not a connection any
        // more. Keeping the record would have `settle` faithfully redraw a wire the user
        // just deleted.
        const refs = new Set(next.parts.map((part) => part.ref.toLowerCase()))
        next.nets = (next.nets ?? []).filter(
          (net) =>
            kept.some((entity) => entity.id === net.wire) &&
            refs.has(refOf(net.from).toLowerCase()) &&
            refs.has(refOf(net.to).toLowerCase()),
        )
        bump("delete", removed)
        break
      }
      case "move": {
        const selected = new Set(op.ids)
        const m = translate(op.by[0], op.by[1])
        // Parts first: it reads the entity list as it was, to decide whether a whole
        // symbol is selected rather than a piece of one.
        next.parts = movePartsWith(next.parts, selected, m, next.entities)
        next.entities = applyMat(next, selected, m)
        bump("move", op.ids.length)
        break
      }
      case "rotate": {
        const selected = new Set(op.ids)
        const m = rotate(op.deg, op.about ?? pivot(next, selected))
        next.parts = movePartsWith(next.parts, selected, m, next.entities)
        next.entities = applyMat(next, selected, m)
        bump("rotate", op.ids.length)
        break
      }
      case "scale": {
        const selected = new Set(op.ids)
        const m = scale(op.by, op.by, op.about ?? pivot(next, selected))
        next.parts = movePartsWith(next.parts, selected, m, next.entities)
        next.entities = applyMat(next, selected, m)
        bump("scale", op.ids.length)
        break
      }
      case "restyle": {
        if (op.layer && !next.layers.some((layer) => layer.id === op.layer)) {
          throw noLayer(next, op.layer)
        }
        const { op: _op, ids: _ids, ...changes } = op
        const defined = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined))
        next.entities = mapSelected(next, new Set(op.ids), (entity) => ({ ...entity, ...defined }) as Entity)
        bump("restyle", op.ids.length)
        break
      }
      case "addLayer": {
        const id = op.layer.id ?? `l${next.layers.length}`
        if (next.layers.some((layer) => layer.id === id)) throw new BlueprintError(`layer already exists: ${id}`)
        next.layers = [...next.layers, { ...op.layer, id }]
        bump("add layer")
        break
      }
      case "setLayer": {
        if (!next.layers.some((layer) => layer.id === op.id)) throw noLayer(next, op.id)
        next.layers = next.layers.map((layer) => (layer.id === op.id ? { ...layer, ...op.patch } : layer))
        bump("set layer")
        break
      }
      case "setView":
        next = { ...next, viewBox: op.viewBox }
        bump("set view")
        break
      case "place": {
        const { op: _op, ...placement } = op
        // The index only has to make the id prefix unique. Counting placements ever made
        // rather than parts currently present means deleting one never frees its prefix
        // for the next placement — same reasoning as `seq` for entity ids.
        let index = next.parts.length
        const ref = op.label ? refIn(op.label) : undefined
        while (next.parts.some((part) => part.prefix === prefixFor(ref, op.symbol, index + 1))) index += 1
        const placed = placeSymbol(placement, index)
        if (!placed) {
          throw new BlueprintError(`no such symbol: ${op.symbol} — use blueprint_symbol action:"list" to find one`)
        }
        if (next.parts.some((part) => part.ref.toLowerCase() === placed.part.ref.toLowerCase())) {
          throw new BlueprintError(`reference ${placed.part.ref} is already used — give this one a different label`)
        }
        // Recurse through runOps so the symbol's entities go through exactly the same
        // validation, id allocation and layer checks as anything else added by hand.
        const inner = runOps({ ...next, parts: [], nets: [] }, placed.ops)
        next = { ...inner.doc, parts: [...next.parts, placed.part], nets: next.nets ?? [] }
        seq = Math.max(seq, seqOf(next))
        bump(`place ${op.symbol}`)
        break
      }
      case "thread": {
        const { op: _op, layer, ...thread } = op
        let entities: Entity[]
        try {
          // Numbered from `seq`, which only grows, so a deleted thread never lends its ids
          // to a later one.
          entities = threadEntities(thread, next, `thread-${++seq}`)
        } catch (error) {
          throw new BlueprintError(error instanceof Error ? error.message : String(error))
        }
        next = runOps(next, entities.map((entity) => ({ op: "add" as const, entity: { ...entity, ...(layer ? { layer } : {}) } }))).doc
        bump(`thread ${op.size}`)
        break
      }
      case "connect": {
        const from = portAt(next, op.from)
        const to = portAt(next, op.to)
        const route = routeWire({
          from,
          to,
          // The pins decide which way the wire leaves, and the wires already drawn decide
          // which of the remaining shapes is legible. Neither was consulted before, which is
          // how two conductors ended up drawn as one line.
          fromDir: dirAt(next, op.from),
          toDir: dirAt(next, op.to),
          obstacles: obstaclesFor(next),
          wires: wireSegments(next),
        })
        const layer = op.layer ?? next.layers[0]!.id
        if (!next.layers.some((existing) => existing.id === layer)) {
          throw noLayer(next, layer)
        }
        const wire: Op[] = [
          { op: "add", entity: { type: "polyline", pts: route.path, layer, id: `w${++wires}` } },
        ]
        if (op.label) {
          // Written as a text entity in the `REF | key=value` grammar so `checkDoc` can
          // read the wire — that is what makes ampacity, voltage drop and pin clashes
          // apply to a routed net rather than only to a hand-annotated one.
          const mid = route.path[Math.floor(route.path.length / 2)] ?? from
          wire.push({
            op: "add",
            entity: { type: "text", at: [mid[0], mid[1] - 1.5], text: op.label, size: 2, layer, id: `w${wires}-label` },
          })
        }
        const inner = runOps({ ...next, parts: [], nets: [] }, wire)
        // The net is the connection; the polyline is only its current drawing. Recording it
        // is what lets the wire be redrawn when the parts move, instead of being left behind
        // pointing at where a port used to be.
        next = {
          ...inner.doc,
          parts: next.parts,
          nets: [
            ...(next.nets ?? []),
            { id: `n${++nets}`, from: op.from, to: op.to, wire: `w${wires}`, ...(op.label ? { label: op.label } : {}) },
          ],
        }
        seq = Math.max(seq, seqOf(next))
        if (route.blocked) blocked.push(`${op.from}→${op.to}`)
        bump("connect")
        break
      }
      case "arrange": {
        const moves = arrangeParts(next, op.refs)
        if (moves.size === 0) break
        const inner = runOps(
          next,
          [...moves].map(([ref, by]) => {
            const part = next.parts.find((candidate) => candidate.ref === ref)!
            return {
              op: "move" as const,
              ids: next.entities.filter((entity) => entity.id?.startsWith(`${part.prefix}-`)).map((entity) => entity.id!),
              by,
            }
          }),
        )
        next = inner.doc
        bump("arrange", moves.size)
        break
      }
    }
  }

  const warnings = blocked.length > 0
    ? [`no clear route for ${blocked.join(", ")} — the wire crosses a part; move it or route it by hand`]
    : []
  return { doc: { ...next, seq: Math.max(seq, seqOf(next)) }, summary: describe(counts), warnings }
}

/**
 * The passes that turn a placed part into a wired one, in order.
 *
 * Each is a pure `doc -> Op[]`, which is what keeps them out of the op loop and keeps the op
 * loop out of them: no pass can see half-applied state, and every pass runs against a
 * document that is already valid.
 *
 * The order is not arbitrary. Existing nets are put back on their ports before anything reads
 * the wires, so `autowire` and the junction pass see the drawing as it will be rather than as
 * it was. Junctions come after both, since only then are all the wires final. Labels come
 * last because they dodge the wires, and the wires do not dodge them.
 */
const PASSES: readonly ((doc: BlueprintDoc) => Op[])[] = [rerouteOps, autowireOps, junctionOps, placeLabelOps]

/**
 * Applies ops, then everything that follows from them.
 *
 * This is the whole of "the system draws the wires, not the caller". Wire geometry, junction
 * dots and label positions are derived, every time, from where the parts are — so the agent,
 * the web editor and the terminal editor all get the same drawing for the same placements,
 * and none of them can produce a wrong one by supplying coordinates, because none of them
 * supplies coordinates.
 *
 * Every pass must be idempotent: the web editor journals ops on the client and the server
 * re-applies the same list to the stored document, so a pass that changed its mind on a
 * second run would have the saved drawing differ from the one the user approved.
 */
export function applyOps(doc: BlueprintDoc, ops: readonly Op[]): OpResult {
  const first = runOps(doc, ops)
  let next = first.doc
  const warnings = [...first.warnings]
  const summary = [first.summary]
  for (const pass of PASSES) {
    const derived = pass(next)
    if (derived.length === 0) continue
    const run = runOps(next, derived)
    next = run.doc
    // Auto-wiring is never silent. A connection the user did not ask for is harder to notice
    // than a missing one, so every pair this drew is named.
    const pairs = wiredPairs(derived)
    if (pairs.length > 0) summary.push(`auto-wired ${pairs.join(", ")}`)
    warnings.push(...run.warnings)
  }
  return { doc: next, summary: summary.filter(Boolean).join("; "), warnings }
}

/** `compose` re-exported so callers building their own matrices need one import. */
export { compose }
