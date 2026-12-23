import { useKeyboard, useTerminalDimensions } from "@opentui/react"
import { useEffect, useMemo, useRef, useState } from "react"
import { checkDoc, type CheckDomain } from "../../blueprint/check.ts"
import { readCredentials } from "../../blueprint/credentials.ts"
import { shapeFrom, TOOLS, type Tool } from "../../blueprint/draw.ts"
import { DEFAULT_FIT, fitStroke, type StrokePoint, type Tool as FitTool } from "../../blueprint/fit.ts"
import { merge3 } from "../../blueprint/merge.ts"
import { applyOps, type Op } from "../../blueprint/ops.ts"
import { entitiesWithin, hitTest } from "../../blueprint/pick.ts"
import { bbox } from "../../blueprint/geom.ts"
import { autoView, renderCells, type Cell, type Viewport } from "../../blueprint/render-braille.ts"
import { BlueprintError, serialize, type BlueprintDoc, type Pt } from "../../blueprint/schema.ts"
import { searchSymbols, GRID } from "../../blueprint/symbols/index.ts"
import { exists, readDoc, writeDoc } from "../../blueprint/store.ts"
import { THREAD_SIZES, threadFrom, wholeThreads, type ThreadStyle } from "../../blueprint/thread.ts"
import type { Theme } from "../../config/theme.ts"
import { DEFAULT_GESTURES, type GestureConfig, type GestureEvent } from "../../pi/gestures.ts"
import { remoteSource, type Camera } from "../../pi/hand-source.ts"
import { endpointsOf, TOOLS as FIT_TOOLS } from "../../pi/index.ts"
import { Cells, palette, useDoc } from "./blueprint-view.tsx"
import { Modal } from "./dialog.tsx"
import { HAND_LEGEND, useHandPen, type HandSourceFactory } from "./use-hand-pen.ts"

/**
 * The blueprint editor, fullscreen, in the terminal.
 *
 * Same tools, same keys, same operations and the same file as the web editor: `TOOLS` and
 * `shapeFrom` come from `draw.ts`, selection from `pick.ts`, symbol placement from the
 * `place` op, and undo is a slice of a journal replayed with `applyOps` — which is exactly
 * what `useEditorDoc` does in the browser. Nothing here is a second drawing engine; a rect
 * drawn in this box and a rect drawn in Chrome are the same three lines of JSON.
 *
 * ponytail: the journal is local state rather than a shared `session.ts` module. It is six
 * lines and the web hook already has its own copy; extract it when there is a third caller.
 */

/** What the keyboard is doing right now. Only one of these can be true at a time. */
type Mode =
  | { kind: "draw" }
  /** Mid-drag: the first corner is down, the cursor is choosing the second. */
  | { kind: "drag"; from: Pt }
  | { kind: "symbols"; query: string; index: number }
  | { kind: "text"; at: Pt; typed: string }
  /** Wiring two ports. `from` is set once the first is chosen. */
  | { kind: "connect"; from?: string }

const RAIL = 16
const SIDE = 30

/** Cursor step. The schematic grid, so a port always lands exactly on the cursor. */
const STEP = GRID

const zoom = (view: Viewport, factor: number): Viewport => {
  const [x, y, w, h] = view
  return [x + (w - w * factor) / 2, y + (h - h * factor) / 2, w * factor, h * factor]
}

const pan = (view: Viewport, by: Pt): Viewport => [view[0] + by[0], view[1] + by[1], view[2], view[3]]

/**
 * Camera edge ignored on every side. Landmarks get unreliable as the hand leaves the frame,
 * so the inner 70% is what maps onto the view — the edge of the drawing is reachable
 * without the hand half out of shot.
 */
const HAND_MARGIN = 0.15

/**
 * Camera pixels to sheet coordinates. One scale for both axes, or a circle drawn in the air
 * lands as an ellipse; "cover" rather than "fit", so every part of the view is reachable
 * and the overshoot is clamped.
 */
export function cameraToSheet(at: [number, number], camera: Camera, view: Viewport): Pt {
  const zoneW = camera.width * (1 - 2 * HAND_MARGIN)
  const zoneH = camera.height * (1 - 2 * HAND_MARGIN)
  const scale = Math.max(view[2] / zoneW, view[3] / zoneH)
  const cx = view[0] + view[2] / 2 + (at[0] - camera.width / 2) * scale
  const cy = view[1] + view[3] / 2 + (at[1] - camera.height / 2) * scale
  const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value))
  return [clamp(cx, view[0], view[0] + view[2]), clamp(cy, view[1], view[1] + view[3])]
}

/** Nearest port to a point, as the `"REF.PORT"` address `connect` takes. */
function nearestPort(doc: BlueprintDoc, to: Pt): { address: string; at: Pt } | undefined {
  let best: { address: string; at: Pt; distance: number } | undefined
  for (const part of doc.parts) {
    part.ports.forEach((port, index) => {
      const distance = Math.hypot(port[0] - to[0], port[1] - to[1])
      if (!best || distance < best.distance) {
        best = { address: `${part.ref}.${index + 1}`, at: port, distance }
      }
    })
  }
  return best && { address: best.address, at: best.at }
}

export function BlueprintEditor({
  root,
  name,
  theme,
  domain = "general",
  onClose,
  gestures,
  fitTuning,
  handSource,
  handOnOpen,
}: {
  root: string
  name: string
  theme: Theme
  domain?: CheckDomain
  onClose: () => void
  /** `blueprint.pi.gestures` / `.fit` from config: the same tuning knobs as the Pi rig. */
  gestures?: Partial<GestureConfig>
  fitTuning?: Partial<typeof DEFAULT_FIT>
  /** Where hands come from. Defaults to the paired web API; tests pass a scripted source. */
  handSource?: HandSourceFactory
  /** Start drawing by hand at once: the camera was already on for gestures, so it stays on. */
  handOnOpen?: boolean
}) {
  const { width, height } = useTerminalDimensions()
  /** Bumped after a save, so the base document is re-read from disk. */
  const [revision, setRevision] = useState(0)
  const loaded = useDoc(root, name, revision)
  const base = loaded && "doc" in loaded ? loaded.doc : undefined

  const [journal, setJournal] = useState<Op[]>([])
  const [redoable, setRedoable] = useState<Op[]>([])
  const [tool, setTool] = useState<Tool>("select")
  const [thread, setThread] = useState<ThreadStyle>({ kind: "internal", size: "M6" })
  const [mode, setMode] = useState<Mode>({ kind: "draw" })
  /** Null until the reader moves it: it starts in the middle of whatever is drawn. */
  const [cursor, setCursor] = useState<Pt | null>(null)
  const [selection, setSelection] = useState<string[]>([])
  const [layer, setLayer] = useState(0)
  /** Undefined means "fit the drawing"; set once the user zooms or pans. */
  const [view, setView] = useState<Viewport | undefined>(undefined)
  const [grid, setGrid] = useState(true)
  const [status, setStatus] = useState<string>("")
  /** Set while drawing by hand; the factory starts the camera, clearing it stops it. */
  const [hand, setHand] = useState<HandSourceFactory | undefined>(undefined)
  const [handTool, setHandTool] = useState<FitTool>("auto")
  /** A ref, not state: several pen events can land between two renders. */
  const stroke = useRef<StrokePoint[]>([])

  // Every op was validated against this exact prefix when it was pushed, so the replay
  // cannot fail — but a throw here would blank the drawing, so it falls back to the base.
  const doc = useMemo(() => {
    if (!base) return undefined
    if (journal.length === 0) return base
    try {
      return applyOps(base, journal).doc
    } catch {
      return base
    }
  }, [base, journal])

  /**
   * Where the cursor is. Starting it at the origin looked right and was not: the view fits
   * what is drawn, and on a schematic drawn away from the origin that puts the cursor off
   * screen before the first keypress.
   */
  const at = useMemo((): Pt => {
    if (cursor) return cursor
    const box = doc ? bbox(doc.entities) : undefined
    if (!box) return [0, 0]
    const snap = (value: number) => Math.round(value / STEP) * STEP
    return [snap((box[0] + box[2]) / 2), snap((box[1] + box[3]) / 2)]
  }, [cursor, doc])

  const cols = Math.max(10, width - RAIL - SIDE - 4)
  const rows = Math.max(6, height - 6)
  // Until the reader zooms or pans, the view fits the drawing *and* the cursor — a cursor
  // that has walked off the sheet is a cursor nobody can aim.
  const fitted = useMemo((): Viewport | undefined => {
    if (!doc) return undefined
    const [vx, vy, vw, vh] = autoView(doc)
    const x0 = Math.min(vx, at[0])
    const y0 = Math.min(vy, at[1])
    return [x0, y0, Math.max(vx + vw, at[0]) - x0, Math.max(vy + vh, at[1]) - y0]
  }, [doc, at])
  const rendered = useMemo(
    () => (doc ? renderCells(doc, { cols, rows, view: view ?? fitted, grid: grid ? STEP * 4 : undefined, scaleBar: true }) : undefined),
    [doc, cols, rows, view, fitted, grid],
  )

  /** Applies ops optimistically, refusing the batch rather than storing something invalid. */
  const push = (...ops: Op[]) => {
    if (!doc || ops.length === 0) return false
    try {
      const result = applyOps(doc, ops)
      setStatus(result.warnings[0] ?? result.summary)
    } catch (error) {
      setStatus(error instanceof BlueprintError ? error.message : String(error))
      return false
    }
    setJournal((current) => [...current, ...ops])
    setRedoable([])
    return true
  }

  const layerId = doc?.layers[Math.min(layer, (doc.layers.length ?? 1) - 1)]?.id ?? "l0"

  const undo = () =>
    setJournal((current) => {
      const last = current.at(-1)
      if (!last) return current
      setRedoable((stack) => [...stack, last])
      return current.slice(0, -1)
    })

  /**
   * Commits the journal. False, with the reason on the status line, if the write failed.
   *
   * The table and the agent write the same file, so it may have moved on since it was opened.
   * Then the two are merged. Not the journal replayed on the new file: its ids belong to the
   * file as it was opened, and `move e7` would move whatever is called e7 now.
   */
  const save = () => {
    if (!doc || !base) return false
    try {
      // A deleted file is simply saved again. One that does not parse throws, and stays as it is.
      const disk = exists(root, name) ? readDoc(root, name) : base
      // Only when it changed: a merge joins the two sheets, which would undo making one smaller.
      const merged = serialize(disk) === serialize(base) ? undefined : merge3(base, doc, disk)
      const sha = writeDoc(root, name, merged?.doc ?? doc, `edit ${name} in the terminal`)
      setJournal([])
      setRedoable([])
      setRevision((n) => n + 1)
      const notes = merged ? ["merged with changes made elsewhere", ...merged.conflicts.map((conflict) => conflict.note)] : []
      setStatus([`saved ${sha}`, ...notes].join(" · "))
      return true
    } catch (error) {
      setStatus(error instanceof BlueprintError ? error.message : String(error))
      return false
    }
  }

  /**
   * Leaving keeps what was drawn. It used to drop the journal without a word, so a stroke
   * that was on screen a moment ago was simply gone; every save is a commit, so `u` before
   * leaving is the way to throw work away.
   */
  const close = () => {
    if (journal.length > 0 && !save()) return
    onClose()
  }

  const tuning = useMemo(() => ({ ...DEFAULT_GESTURES, lostFrames: 3, ...gestures }), [gestures])
  const fitting = { ...DEFAULT_FIT, ...fitTuning }

  const stopHand = (message?: string) => {
    setHand(undefined)
    stroke.current = []
    if (message !== undefined) setStatus(message)
  }

  const startHand = (current: Viewport) => {
    let factory = handSource
    if (!factory) {
      let credentials: ReturnType<typeof readCredentials>
      try {
        credentials = readCredentials()
      } catch (error) {
        setStatus(error instanceof Error ? error.message : String(error))
        return
      }
      if (!credentials) {
        setStatus("pair first (jarvis pair) — the hand model runs on your cloud")
        return
      }
      factory = (onStats) => remoteSource({ baseUrl: credentials.baseUrl, token: credentials.token, onStats })
    }
    // Frozen while the hand is up: the fitted view follows the cursor, and a view that moves
    // under a stroke moves the stroke.
    setView(current)
    setHand(() => factory)
    setStatus("hand on — pinch to draw")
  }

  const pen = useHandPen({
    source: hand,
    tuning,
    onEvent: (event: GestureEvent, t: number, camera: Camera) => {
      if (!doc || !rendered) return
      const toSheet = (at: [number, number]) => cameraToSheet(at, camera, rendered.view)
      if (event.type === "pen-down" || event.type === "pen-move") {
        const [x, y] = toSheet(event.at)
        if (event.type === "pen-down") stroke.current = []
        stroke.current.push({ x, y, t })
      } else if (event.type === "pen-up") {
        const points = stroke.current
        stroke.current = []
        // The fix-up step. Tolerance is one terminal cell: wobble smaller than that is
        // invisible here, so keeping it would only add vertices nobody asked for.
        const cell = rendered.view[2] / cols
        const entity = fitStroke(points, {
          tool: handTool,
          snapPoints: endpointsOf(doc),
          tolerance: Math.max(fitting.tolerance, cell),
          smoothing: fitting.smoothing,
          snapGrid: fitting.snapGrid,
          snapRadius: Math.max(fitting.snapRadius, cell * 2),
        })
        if (entity) push({ op: "add", entity: { ...entity, layer: layerId } })
        else if (points.length > 1) setStatus("too small to be a shape")
      } else if (event.type === "cancel") {
        stroke.current = []
        setStatus("stroke cancelled")
      } else if (event.type === "undo") {
        undo()
        setStatus("undone")
      } else if (event.type === "palette") {
        const next = FIT_TOOLS[(FIT_TOOLS.indexOf(handTool) + 1) % FIT_TOOLS.length]!
        setHandTool(next)
        setStatus(`hand tool: ${next}`)
      } else if (event.type === "zoom") {
        setView(zoom(rendered.view, 1 / event.scale))
      }
    },
  })
  if (hand && pen.error) stopHand(pen.error)

  // Once, as soon as there is a view to draw into.
  const handStarted = useRef(false)
  useEffect(() => {
    if (!handOnOpen || handStarted.current || !rendered) return
    handStarted.current = true
    startHand(rendered.view)
  }, [handOnOpen, rendered])

  useKeyboard((key) => {
    if (!doc || !rendered) return
    const stop = () => key.stopPropagation()

    // A mode that is reading text owns the keyboard entirely, or `l` types a letter and
    // switches to the line tool at the same time.
    if (mode.kind === "symbols") {
      const matches = searchSymbols({ query: mode.query })
      if (key.name === "escape") setMode({ kind: "draw" })
      else if (key.name === "up") setMode({ ...mode, index: Math.max(0, mode.index - 1) })
      else if (key.name === "down") setMode({ ...mode, index: Math.min(matches.length - 1, mode.index + 1) })
      else if (key.name === "backspace") setMode({ ...mode, query: mode.query.slice(0, -1), index: 0 })
      else if (key.name === "return") {
        const chosen = matches[mode.index]
        if (chosen) {
          push({ op: "place", symbol: chosen.name, at, layer: layerId })
          setMode({ kind: "draw" })
        }
      } else if (key.sequence && key.sequence.length === 1 && !key.ctrl) {
        setMode({ ...mode, query: mode.query + key.sequence, index: 0 })
      }
      return stop()
    }

    if (mode.kind === "text") {
      if (key.name === "escape") setMode({ kind: "draw" })
      else if (key.name === "backspace") setMode({ ...mode, typed: mode.typed.slice(0, -1) })
      else if (key.name === "return") {
        if (mode.typed) push({ op: "add", entity: { type: "text", at: mode.at, text: mode.typed, layer: layerId } })
        setMode({ kind: "draw" })
      } else if (key.sequence && key.sequence.length === 1 && !key.ctrl) {
        setMode({ ...mode, typed: mode.typed + key.sequence })
      }
      return stop()
    }

    // `q` as well as escape, like `Panel`: a bare ESC is ambiguous — it is also the first
    // byte of every arrow key — so a terminal that waits to disambiguate makes escape feel
    // sticky, and there should always be a way out that does not.
    // Innermost first. The hand used to go first, so backing out of a half-drawn line
    // switched the camera off and left the line half drawn.
    if (key.name === "escape" || (key.name === "q" && !key.ctrl)) {
      if (mode.kind !== "draw") setMode({ kind: "draw" })
      else if (selection.length > 0) setSelection([])
      else if (hand) stopHand("hand off")
      else close()
      return stop()
    }

    // Cursor, or pan when there is nothing to point at.
    const far = key.shift ? 10 : 1
    const arrow: Record<string, Pt> = {
      left: [-STEP * far, 0],
      right: [STEP * far, 0],
      up: [0, -STEP * far],
      down: [0, STEP * far],
    }
    const move = arrow[key.name ?? ""]
    if (move) {
      if (key.ctrl) setView(pan(view ?? rendered.view, move))
      else setCursor([at[0] + move[0], at[1] + move[1]])
      return stop()
    }

    if (key.name === "return") {
      if (mode.kind === "connect") {
        const port = nearestPort(doc, at)
        if (!port) setStatus("nothing placed yet — press s to drop a symbol first")
        else if (!mode.from) {
          setCursor(port.at)
          setMode({ kind: "connect", from: port.address })
          setStatus(`from ${port.address} — move to the other port and press enter`)
        } else {
          push({ op: "connect", from: mode.from, to: port.address, layer: layerId })
          setMode({ kind: "draw" })
        }
        return stop()
      }
      if (tool === "select") {
        if (mode.kind === "drag") {
          setSelection(wholeThreads(doc, entitiesWithin(doc, mode.from, at)))
          setMode({ kind: "draw" })
        } else {
          const hit = hitTest(doc, at, STEP)
          const found = hit ? wholeThreads(doc, [hit]) : []
          if (hit) setSelection(key.shift ? [...new Set([...selection, ...found])] : found)
          else setMode({ kind: "drag", from: at })
        }
        return stop()
      }
      if (tool === "text") {
        setMode({ kind: "text", at, typed: "" })
        return stop()
      }
      if (tool === "polyline" || tool === "arc") {
        // Both need a third point the two-point model has nowhere to put. Said out loud
        // rather than silently doing something else.
        setStatus(`${tool} needs the web editor — it takes three points`)
        return stop()
      }
      if (mode.kind === "drag") {
        const entity = shapeFrom(tool, mode.from, at, layerId)
        if (tool === "thread") push({ op: "thread", ...threadFrom(thread, mode.from, at, doc.units), layer: layerId })
        else if (entity) push({ op: "add", entity })
        else setStatus("that shape has no size")
        setMode({ kind: "draw" })
      } else {
        setMode({ kind: "drag", from: at })
      }
      return stop()
    }

    const picked = TOOLS.find((entry) => entry.key === key.name && !key.ctrl && !key.shift)
    if (picked) {
      if (picked.id === "freehand") {
        if (hand) stopHand("hand off")
        else startHand(view ?? rendered.view)
      } else if (picked.pointer) setStatus(`${picked.label} needs a pointer — use the web editor`)
      else if (picked.id === "symbol") setMode({ kind: "symbols", query: "", index: 0 })
      else {
        setTool(picked.id)
        // The shape picked is the shape the hand draws, now or once `f` turns it on —
        // otherwise `l` then a pinch still fits whatever `auto` guesses.
        const shape = (FIT_TOOLS as string[]).includes(picked.id) ? (picked.id as FitTool) : "auto"
        setHandTool(shape)
        setMode({ kind: "draw" })
        setStatus(hand ? `hand draws: ${shape}` : picked.hint)
      }
      return stop()
    }

    // Only while the thread tool is out, so these keys mean nothing anywhere else.
    if (tool === "thread" && !key.ctrl) {
      const step = key.sequence === "]" ? 1 : key.sequence === "[" ? -1 : 0
      if (step) {
        const next = THREAD_SIZES.indexOf(thread.size) + step
        setThread({ ...thread, size: THREAD_SIZES[Math.max(0, Math.min(THREAD_SIZES.length - 1, next))]! })
        return stop()
      }
      if (key.name === "k") {
        setThread({ ...thread, kind: thread.kind === "internal" ? "external" : "internal" })
        return stop()
      }
      if (key.name === "o" && thread.kind === "internal") {
        setThread({ ...thread, through: !thread.through })
        return stop()
      }
    }

    if (key.name === "u" && !key.ctrl) {
      undo()
      return stop()
    }
    if (key.name === "r" && key.ctrl) {
      setRedoable((stack) => {
        const last = stack.at(-1)
        if (!last) return stack
        setJournal((current) => [...current, last])
        return stack.slice(0, -1)
      })
      return stop()
    }
    if (key.name === "x" && selection.length > 0) {
      push({ op: "delete", ids: selection })
      setSelection([])
      return stop()
    }
    if (key.name === "n") {
      setMode({ kind: "connect" })
      setStatus("move to a port and press enter, then to the second port")
      return stop()
    }
    if (key.name === "a" && key.shift) {
      push({ op: "arrange" })
      return stop()
    }
    if (key.name === "tab") {
      setLayer((current) => (current + 1) % doc.layers.length)
      return stop()
    }
    if (key.name === "w") {
      if (journal.length === 0) setStatus("nothing to save")
      else save()
      return stop()
    }
    if (key.sequence === "+" || key.sequence === "=") {
      setView(zoom(view ?? rendered.view, 0.8))
      return stop()
    }
    if (key.sequence === "-" || key.sequence === "_") {
      setView(zoom(view ?? rendered.view, 1.25))
      return stop()
    }
    if (key.name === "g" && !key.ctrl) {
      setGrid((shown) => !shown)
      setStatus(grid ? "grid off" : "grid on")
      return stop()
    }
    if (key.name === "0") {
      setView(undefined)
      return stop()
    }
    stop()
  })

  if (!loaded) return null
  if ("error" in loaded || !doc || !rendered) {
    return (
      <Modal>
        <box style={{ width: "100%", height: "100%", backgroundColor: theme.bg, padding: 2 }}>
          <text fg={theme.error}>{loaded && "error" in loaded ? loaded.error : "could not read that blueprint"}</text>
          <text fg={theme.dim}>esc to close</text>
        </box>
      </Modal>
    )
  }

  // Cursor and port marks go on after the drawing, so they are never mistaken for geometry.
  const marks: Cell[][] = rendered.cells.map((row) => [...row])
  const mark = (at: Pt, ch: string) => {
    const [col, row] = rendered.toCell(at)
    const target = marks[row]
    if (target?.[col]) target[col] = { ch, layer: undefined }
  }
  if (mode.kind === "connect") for (const part of doc.parts) for (const port of part.ports) mark(port, "○")
  for (const id of selection) {
    const entity = doc.entities.find((candidate) => candidate.id === id)
    if (entity?.type === "text") mark(entity.at, "▣")
  }
  if (mode.kind === "drag") mark(mode.from, "┌")
  mark(at, mode.kind === "drag" ? "┘" : "┼")
  // The live stroke is raw samples — what the hand did — and snaps to a clean shape on release.
  for (const point of stroke.current) mark([point.x, point.y], "•")
  if (hand && pen.cursor && pen.camera) mark(cameraToSheet(pen.cursor, pen.camera, rendered.view), pen.drawing ? "●" : "◎")
  // What the camera sees goes first: on a narrow terminal the tail is what gets cut.
  const handLine = hand
    ? ` ${pen.seen ?? "starting camera…"} · hand ${pen.stats ? `${pen.stats.state === "live" ? "●" : "○"} ${pen.stats.state} ${pen.stats.fps}fps ${pen.stats.rttMs}ms` : "●"} · tool ${handTool} · ${HAND_LEGEND.map(([glyph, does]) => `${glyph} ${does}`).join(" · ")} · f stop`
    : undefined

  const report = checkDoc(doc, domain)
  const errors = report.findings.filter((finding) => finding.severity === "error")
  const selected = selection.length === 1 ? doc.entities.find((entity) => entity.id === selection[0]) : undefined
  const symbolMatches = mode.kind === "symbols" ? searchSymbols({ query: mode.query }).slice(0, rows - 2) : []
  /** Truncated, not wrapped: a wrapped row costs two lines and shoves the search box off. */
  const fit = (text: string) => (text.length > cols ? `${text.slice(0, cols - 1)}…` : text)

  return (
    <Modal>
      <box style={{ width: "100%", height: "100%", backgroundColor: theme.bg, flexDirection: "column" }}>
        {/* Basis 0 and clipped, so a tall rail on a short terminal loses its tail rather than
            pushing the hand line and the status off the bottom. */}
        <box style={{ flexDirection: "row", flexGrow: 1, flexBasis: 0, overflow: "hidden" }}>
          {/* Tools, same ids and same keys as the web toolbar. */}
          <box style={{ width: RAIL, flexDirection: "column", flexShrink: 0, paddingLeft: 1, overflow: "hidden" }}>
          {/* Its own height, never squeezed: squeezed, the rows draw over each other. */}
          <box style={{ flexDirection: "column", flexShrink: 0 }}>
            <text fg={theme.accent}>{name}</text>
            {TOOLS.map((entry) => (
              <text
                key={entry.id}
                fg={
                  entry.id === "freehand"
                    ? hand
                      ? theme.accent
                      : theme.muted
                    : entry.pointer
                      ? theme.dim
                      : entry.id === tool
                        ? theme.accent
                        : theme.muted
                }
              >
                {`${entry.id === tool || (entry.id === "freehand" && hand) ? "▸" : " "} ${entry.key}  ${entry.label}`}
              </text>
            ))}
            <box style={{ height: 1 }} />
            <text fg={theme.muted}>{"  n  connect"}</text>
            <text fg={theme.muted}>{"  A  arrange"}</text>
            <text fg={theme.muted}>{"  x  delete"}</text>
            <text fg={theme.muted}>{"  u  undo"}</text>
            <text fg={theme.muted}>{"  w  save"}</text>
            <text fg={theme.muted}>{"  g  grid"}</text>
            <box style={{ height: 1 }} />
            {/* Listed with the hand off too: the way to learn them is before the camera is on.
                The pose the camera sees right now lights up. */}
            <text fg={hand ? theme.accent : theme.muted}>{" hand  (f)"}</text>
            {HAND_LEGEND.map(([glyph, does]) => (
              <text key={glyph} fg={hand && pen.seen?.split(" ")[0] === glyph ? theme.accent : theme.muted}>
                {`  ${glyph} ${does}`}
              </text>
            ))}
          </box>
          </box>

          {/* The drawing. */}
          <box style={{ flexGrow: 1, flexDirection: "column" }}>
            {mode.kind === "symbols" ? (
              <>
                <text fg={theme.accent}>{`symbol: ${mode.query}▌`}</text>
                {symbolMatches.map((match, index) => (
                  <text key={match.name} fg={index === mode.index ? theme.accent : theme.muted}>
                    {fit(`${index === mode.index ? "▸" : " "} ${match.name}  ${match.symbol.describe}`)}
                  </text>
                ))}
                {symbolMatches.length === 0 && <text fg={theme.dim}>no symbol matches that</text>}
              </>
            ) : (
              <Cells cells={marks} colours={palette(doc, theme)} fallback={theme.fg} />
            )}
          </box>

          {/* Layers, the selection, and the check — the web editor's three right panels. */}
          <box style={{ width: SIDE, flexDirection: "column", flexShrink: 0, paddingLeft: 1 }}>
            <text fg={theme.accent}>layers</text>
            {doc.layers.map((entry, index) => (
              <text key={entry.id} fg={index === layer ? theme.fg : theme.muted}>
                {`${index === layer ? "▸" : " "} ${entry.name}${entry.visible === false ? " (hidden)" : ""}`}
              </text>
            ))}
            <box style={{ height: 1 }} />
            {tool === "thread" && (
              <box style={{ flexDirection: "column", flexShrink: 0, marginBottom: 1 }}>
                <text fg={theme.accent}>thread</text>
                <text fg={theme.fg}>
                  {`  ${thread.size} ${thread.kind === "internal" ? `hole${thread.through ? ", through" : ""}` : "rod"}`}
                </text>
                <text fg={theme.muted}>{"  [ ] size · k hole/rod"}</text>
                {thread.kind === "internal" && <text fg={theme.muted}>{"  o all the way through"}</text>}
                <text fg={theme.muted}>{"  enter twice: front view"}</text>
                <text fg={theme.muted}>{"  enter, move, enter: side"}</text>
              </box>
            )}
            <text fg={theme.accent}>selection</text>
            <text fg={theme.muted}>
              {selected
                ? `${selected.id}  ${selected.type}`
                : selection.length > 0
                  ? `${selection.length} entities`
                  : "nothing"}
            </text>
            <box style={{ height: 1 }} />
            <text fg={theme.accent}>{`check · ${domain}`}</text>
            <text fg={errors.length > 0 ? theme.error : theme.success}>
              {`${errors.length} errors · ${report.findings.length - errors.length} notes`}
            </text>
            {report.unchecked.length > 0 && (
              <text fg={theme.warning}>{`${report.unchecked.length} NOT CHECKED`}</text>
            )}
            {report.findings.slice(0, 6).map((finding, index) => (
              <text key={index} fg={finding.severity === "error" ? theme.error : theme.muted}>
                {`  ${finding.message}`}
              </text>
            ))}
          </box>
        </box>

        {handLine ? (
          <text fg={!pen.stats || pen.stats.state === "live" ? theme.accent : theme.warning}>{handLine}</text>
        ) : (
          <text fg={theme.dim}>
            {` [${at[0].toFixed(1)}, ${at[1].toFixed(1)}] ${doc.units} · ${doc.entities.length} entities · ${doc.parts.length} parts · ${journal.length > 0 ? `${journal.length} unsaved` : "saved"} · enter draw · f hand · +/- zoom · ctrl+arrows pan · 0 fit · esc/q close`}
          </text>
        )}
        <text fg={status ? theme.warning : theme.dim}>{` ${status}`}</text>
      </box>
    </Modal>
  )
}
