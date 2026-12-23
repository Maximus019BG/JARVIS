import { diffDocs, type DocDiff } from "../blueprint/diff.ts"
import { applyOps } from "../blueprint/ops.ts"
import { emptyDoc, parseDoc, seqOf, serialize, type BlueprintDoc, type Entity } from "../blueprint/schema.ts"
import { docText, writeDoc } from "../blueprint/store.ts"

/**
 * The projected drawing, kept in step with its file.
 *
 * The agent edits the same file from another process, so the copy in memory is only ever the
 * last one seen. Every change here therefore starts from a fresh read: saving the old copy
 * would silently delete whatever the agent had done since.
 *
 * ponytail: read-then-write, not a lock. An edit that lands in the few milliseconds between
 * the two is still lost; take a lock file in `writeDoc` if that ever shows up in practice.
 */
export class LiveDoc {
  doc: BlueprintDoc
  /** The file text `doc` came from, so an unchanged file costs one read and no parse. */
  private text: string | undefined
  /** Ids drawn in this run, oldest first: the only ones a fist may remove. */
  private mine: string[] = []

  constructor(
    private readonly root: string,
    private readonly name: string,
    /** Called when somebody else changed the drawing, after `doc` holds their version. */
    private readonly onForeign: (diff: DocDiff) => void = () => {},
  ) {
    this.text = docText(root, name)
    this.doc = this.text === undefined ? emptyDoc(name) : parseDoc(this.text)
  }

  /**
   * Loads the file if it changed. Throws when it cannot be parsed, leaving `doc` alone and the
   * text unrecorded, so the next call tries again. A deleted file also leaves `doc` alone: the
   * table keeps the last drawing, and the next stroke saves it again.
   */
  refresh(): void {
    const text = docText(this.root, this.name)
    if (text === undefined || text === this.text) return
    const fresh = parseDoc(text)
    const diff = diffDocs(this.doc, fresh)
    // Deleted and created again under the same name: ids start over, so ours mean nothing.
    if (fresh.id !== this.doc.id) this.mine = []
    // An id that is gone, or now names another kind of shape, is not our stroke any more. The
    // terminal editor merges when it saves, and when both drew an `e7` its shape keeps the id
    // and our stroke becomes `e7-b`. ponytail: the same kind of shape under that id still
    // passes for ours, so a fist removes the editor's; follow the rename here if that happens.
    const lost = new Set(
      diff.entities
        .filter((change) => change.kind === "removed" || (change.kind === "modified" && change.before.type !== change.after.type))
        .map((change) => change.id),
    )
    this.mine = this.mine.filter((id) => !lost.has(id))
    this.doc = fresh
    this.text = text
    this.onForeign(diff)
  }

  /** Adds what `draw` makes of the current drawing. Returns the summary, or undefined for no entity. */
  commit(draw: (doc: BlueprintDoc) => Entity | undefined): string | undefined {
    this.refresh()
    const entity = draw(this.doc)
    if (!entity) return undefined
    const id = `e${seqOf(this.doc) + 1}`
    const result = applyOps(this.doc, [{ op: "add", entity: { ...entity, id } }])
    try {
      this.save(result.doc, result.summary)
    } finally {
      // Only once it is in the file: an id that never got there can still go to someone else.
      if (this.doc === result.doc) this.mine.push(id)
    }
    return result.summary
  }

  /** Removes the newest entity drawn in this run that still exists, and returns it. */
  undo(): Entity | undefined {
    this.refresh()
    let last: Entity | undefined
    while (!last && this.mine.length > 0) {
      const id = this.mine.pop()
      last = this.doc.entities.find((entity) => entity.id === id)
    }
    if (last) this.save(applyOps(this.doc, [{ op: "delete", ids: [last.id!] }]).doc, "undo")
    return last
  }

  private save(next: BlueprintDoc, message: string): void {
    const text = serialize(next)
    try {
      writeDoc(this.root, this.name, next, message)
    } finally {
      // git can fail after the file itself was written, and the file is what counts. Not
      // compared with `text`: someone else may have edited it while git ran, and the next
      // refresh then reports their edit alone.
      const now = docText(this.root, this.name)
      if (now !== undefined && now !== this.text) {
        this.doc = next
        this.text = text
      }
    }
  }
}
