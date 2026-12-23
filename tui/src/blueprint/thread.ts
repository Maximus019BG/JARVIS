import { apply, bbox, compose, rotate, textCorners, transform, translate } from "./geom.ts"
import type { BlueprintDoc, Entity, PathCommand, Pt } from "./schema.ts"

/**
 * Threads, drawn the way ISO 6410-1 draws them, once for everybody: the agent's
 * `blueprint_thread`, the web toolbar and the terminal editor all push the same `thread` op.
 *
 * A thread is stored as plain circles, arcs, paths and text under one `thread-<n>-` id
 * prefix. There is deliberately no "thread" entity type: a device running an older build
 * refuses a whole drawing over one entity type it does not know, and the renderers, the
 * checker and the merge already handle everything used here.
 *
 * ponytail: nothing remembers the size as data, only the label says it, so resizing a thread
 * is delete and redraw. Store a record beside `parts` if threads ever need editing in place.
 */

export type Thread = {
  /** `internal` is a threaded hole, `external` a threaded rod or bolt. */
  kind: "internal" | "external"
  /** `M6`, or `M6x0.75` for a pitch other than the coarse one. */
  size: string
  /** Centre of the thread seen end-on, or the start of its axis when `to` is given. */
  at: Pt
  /** The other end of the threaded length. Given, the thread is drawn from the side. */
  to?: Pt
  /** More centres with the same thread, end-on only. They share one "4 × M6" label. */
  also?: Pt[]
  /** Threaded depth or length for the label of an end-on view, where it cannot be seen. */
  depth?: number
  through?: boolean
  /** Replaces the generated wording; an empty string leaves the label out. */
  label?: string
}

/** ISO 261 coarse pitches, millimetres. */
const COARSE: Record<string, number> = {
  "2": 0.4, "2.5": 0.45, "3": 0.5, "4": 0.7, "5": 0.8, "6": 1, "8": 1.25,
  "10": 1.5, "12": 1.75, "16": 2, "20": 2.5, "24": 3,
}

export const THREAD_SIZES = Object.keys(COARSE).map((d) => `M${d}`)

/** Millimetres to document units. `px` has no physical size, so it is read as millimetres. */
const PER_MM = { mm: 1, cm: 0.1, in: 1 / 25.4, px: 1 } as const

export type ThreadSize = { name: string; d: number; pitch: number }

/** Nominal diameter and pitch in millimetres, or undefined for anything unreadable. */
export function parseThread(size: string): ThreadSize | undefined {
  const match = /^m\s*(\d+(?:\.\d+)?)(?:\s*[x×*]\s*(\d+(?:\.\d+)?))?$/i.exec(size.trim())
  if (!match) return undefined
  const d = Number(match[1])
  const pitch = match[2] ? Number(match[2]) : COARSE[String(d)]
  // Past this the root would reach the axis: not a thread, a typo.
  if (!pitch || d <= 0 || pitch > d / 2) return undefined
  return { name: `M${d}${match[2] ? `x${pitch}` : ""}`, d, pitch }
}

const THIN = 0.2

const round2 = (value: number) => Math.round(value * 100) / 100

/**
 * 45° hatching inside closed loops, by the even-odd rule, as one path, so a cut face is one
 * line in the file and one entity to select however many strokes it takes.
 */
export function hatch(loops: readonly Pt[][], spacing: number): PathCommand[] {
  const turn = rotate(-45)
  const back = rotate(45)
  const turned = loops.map((loop) => loop.map((p) => apply(turn, p)))
  const ys = turned.flat().map((p) => p[1])
  const top = Math.min(...ys)
  const bottom = Math.max(...ys)
  // A bound on the stroke count, so a mistyped length cannot fill a drawing with hatching.
  const step = Math.max(spacing, (bottom - top) / 300)
  const out: PathCommand[] = []
  for (let y = top + step / 2; y < bottom; y += step) {
    const xs: number[] = []
    for (const loop of turned) {
      loop.forEach((a, i) => {
        const b = loop[(i + 1) % loop.length]!
        if (a[1] <= y !== b[1] <= y) xs.push(a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0]))
      })
    }
    xs.sort((a, b) => a - b)
    for (let i = 0; i + 1 < xs.length; i += 2) {
      // Two loops sharing an edge cross at the same point: a stroke of no length.
      if (xs[i + 1]! - xs[i]! < 1e-9) continue
      const from = apply(back, [xs[i]!, y])
      const to = apply(back, [xs[i + 1]!, y])
      out.push(["M", ...from], ["L", ...to])
    }
  }
  return out
}

/** Long dash, short dash: the centre-line pattern, which `dash` has no value for. */
function centreLine(length: number, from: number, unit: number): Entity {
  const d: PathCommand[] = []
  const end = from + length
  // At most 60 repeats; the pattern stretches rather than the path growing with the length.
  const k = Math.max(unit, length / (6 * 60))
  for (let u = from; u < end; u += 6 * k) {
    d.push(["M", u, 0], ["L", Math.min(end, u + 4 * k), 0])
    if (u + 4.7 * k < end) d.push(["M", u + 4.7 * k, 0], ["L", Math.min(end, u + 5.3 * k), 0])
  }
  return { type: "path", d, width: THIN }
}

const line = (a: Pt, b: Pt, thin = false): Entity => ({ type: "line", a, b, ...(thin ? { width: THIN } : {}) })

/** Seen end-on. The crest is a full thick circle, the root a thin three-quarter arc. */
function endView(kind: Thread["kind"], at: Pt, major: number, minor: number): Entity[] {
  const [full, arc] = kind === "internal" ? [minor, major] : [major, minor]
  const reach = major * 1.35
  return [
    { type: "circle", c: at, r: full },
    // The gap goes top right; angles run clockwise because Y points down.
    { type: "arc", c: at, r: arc, a0: 0, a1: 270, width: THIN },
    line([at[0] - reach, at[1]], [at[0] + reach, at[1]], true),
    line([at[0], at[1] - reach], [at[0], at[1] + reach], true),
  ]
}

/**
 * Seen from the side with the axis along +X from the origin: a rod as it looks, a hole with
 * the material around it cut open and hatched, so it reads as a hole and not as a rod.
 */
function sideView(thread: Thread, length: number, major: number, minor: number, mm: number): Entity[] {
  const d = major * 2
  if (thread.kind === "external") {
    return [
      { type: "polyline", pts: [[0, -major], [length, -major], [length, major], [0, major]], closed: true },
      line([0, -minor], [length, -minor], true),
      line([0, minor], [length, minor], true),
      centreLine(length + d * 0.6, -d * 0.3, mm),
    ]
  }
  const wall = d
  // A tap cannot cut to the bottom of its hole, so a blind one is drilled deeper than it is
  // threaded and ends in the cone the drill leaves (118° included).
  const drilled = thread.through ? length : length + d * 0.5
  const tip = thread.through ? length : drilled + minor * Math.tan((31 * Math.PI) / 180)
  const depth = thread.through ? length : tip + d * 0.5
  const bore: Pt[] = thread.through
    ? [[0, -minor], [length, -minor], [length, minor], [0, minor]]
    : [[0, -minor], [drilled, -minor], [tip, 0], [drilled, minor], [0, minor]]
  const material: Pt[] = [[0, -wall], [depth, -wall], [depth, wall], [0, wall]]
  return [
    { type: "path", d: hatch([material, bore], Math.min(3 * mm, Math.max(0.8 * mm, d / 4))), width: THIN },
    line([0, -wall], [0, wall]),
    ...(thread.through
      ? [line([0, -minor], [length, -minor]), line([0, minor], [length, minor]), line([length, -wall], [length, wall])]
      : [
          { type: "polyline" as const, pts: bore },
          line([length, -major], [length, major]),
          line([drilled, -minor], [drilled, minor]),
        ]),
    line([0, -major], [length, -major], true),
    line([0, major], [length, major], true),
    // Where the cut-open patch stops. Thin, because it is not an edge of the part.
    ...(thread.through
      ? [line([0, -wall], [length, -wall], true), line([0, wall], [length, wall], true)]
      : [{ type: "polyline" as const, pts: material, width: THIN }]),
    centreLine(depth + d * 0.6, -d * 0.3, mm),
  ]
}

/** Plain words before symbols: "4 × M6 threaded hole, 12 mm deep". */
function wording(thread: Thread, name: string, length: number | undefined, units: string): string {
  const count = 1 + (thread.also?.length ?? 0)
  const noun = thread.kind === "internal" ? "threaded hole" : "thread"
  const extent =
    thread.kind === "internal" && thread.through
      ? ", all the way through"
      : length
        ? `, ${round2(length)} ${units} ${thread.kind === "internal" ? "deep" : "long"}`
        : ""
  return `${count > 1 ? `${count} × ` : ""}${name} ${noun}${count > 1 ? "s" : ""}${extent}`
}

/**
 * The entities for one thread, with ids. Throws a plain `Error` for a thread that cannot be
 * drawn; `applyOps` turns it into a `BlueprintError`.
 */
export function threadEntities(thread: Thread, doc: Pick<BlueprintDoc, "units" | "viewBox">, prefix: string): Entity[] {
  const size = parseThread(thread.size)
  if (!size) {
    throw new Error(`cannot read thread size "${thread.size}": use ${THREAD_SIZES.join(", ")}, or give the pitch, e.g. M6x0.75`)
  }
  if (thread.to && thread.also?.length) throw new Error("`also` repeats an end-on thread; leave out `to`")
  const mm = PER_MM[doc.units]
  const major = (size.d / 2) * mm
  // 0.5413 × pitch is the real thread height. ISO 6410-1 asks for at least 0.7 mm between the
  // two lines whatever the size, or a small thread prints as one thick line; the cap keeps an
  // M2 looking like a hole.
  const height = Math.max(0.5413 * size.pitch, Math.min(0.7, size.d * 0.15)) * mm
  const minor = major - height

  let entities: Entity[]
  let length = thread.depth
  if (thread.to) {
    const [dx, dy] = [thread.to[0] - thread.at[0], thread.to[1] - thread.at[1]]
    length = Math.hypot(dx, dy)
    if (length === 0) throw new Error("the thread has no length: `at` and `to` are the same point")
    const m = compose(translate(thread.at[0], thread.at[1]), rotate((Math.atan2(dy, dx) * 180) / Math.PI))
    entities = sideView(thread, length, major, minor, mm).map((entity) => transform(entity, m))
  } else {
    entities = [thread.at, ...(thread.also ?? [])].flatMap((at) => endView(thread.kind, at, major, minor))
  }

  const text = thread.label ?? wording(thread, size.name, length, doc.units)
  if (text) {
    // Over the first one, not over the whole group: a label past the last hole of a bolt circle
    // does not say which hole it means. Above rather than beside, because the terminal centres
    // text on its anchor and would print it across the thread.
    const box = bbox(thread.to ? entities : entities.slice(0, 4))!
    const label = { type: "text" as const, at: [0, 0] as Pt, text, size: 2.5 * mm }
    const width = textCorners(label)[1]![0]
    const [left, top, sheet] = doc.viewBox
    const above = box[1] - mm
    entities.push({
      ...label,
      at: [Math.max(left, Math.min(box[0], left + sheet - width)), above - label.size < top ? box[3] + mm + label.size : above],
    })
  }
  const last = text ? entities.length - 1 : -1
  return entities.map((entity, i) => ({ ...entity, id: `${prefix}-${i === last ? "label" : i}` }))
}

export type ThreadStyle = Pick<Thread, "kind" | "size" | "depth" | "through">

/**
 * What the thread tool draws for a press at `from` and a release at `to`, in either editor:
 * the end view for a click, the side view for a drag. A drag shorter than the thread is wide
 * is a click with an unsteady hand.
 */
export function threadFrom(style: ThreadStyle, from: Pt, to: Pt, units: BlueprintDoc["units"]): Thread {
  const wide = (parseThread(style.size)?.d ?? 0) * PER_MM[units]
  const side = Math.hypot(to[0] - from[0], to[1] - from[1]) > wide / 2
  const { depth, through, ...rest } = style
  return {
    ...rest,
    at: from,
    ...(side ? { to } : {}),
    // A drag already says how deep, and only a hole can go through.
    ...(depth && !side && !through ? { depth } : {}),
    ...(through && style.kind === "internal" ? { through } : {}),
  }
}

/**
 * Ids grown to whole threads. Clicking one circle of a thread has to pick up all of it, or
 * dragging it tears the thread apart.
 */
export function wholeThreads(doc: BlueprintDoc, ids: readonly string[]): string[] {
  const prefixes = new Set(ids.flatMap((id) => /^thread-\d+-/.exec(id)?.[0] ?? []))
  if (prefixes.size === 0) return [...ids]
  const grown = doc.entities.flatMap((entity) => {
    const prefix = /^thread-\d+-/.exec(entity.id ?? "")?.[0]
    return prefix && prefixes.has(prefix) ? [entity.id!] : []
  })
  return [...new Set([...ids, ...grown])]
}
