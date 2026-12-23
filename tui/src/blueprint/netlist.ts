import type { BlueprintDoc, Part } from "./schema.ts"

/**
 * What is electrically joined to what.
 *
 * The document stores conductors in pairs, `U1.1`–`R1.1`, `R1.1`–`U2.1`, because that is what
 * gets drawn. A rule needs the other view: every port that ends up on one piece of copper.
 *
 * Pure, and free of the symbol library, so the web can import it for the price of this file.
 */
export type NetPort = { address: string; part: Part; /** `""` when the symbol does not name it. */ pin: string }
export type NetNode = { ports: NetPort[]; /** Ids of the polylines that draw it. */ wires: string[] }

/** Joins the nets into nodes. A net naming a port that does not exist joins nothing here; `checkDoc` reports it. */
export function netlist(doc: Pick<BlueprintDoc, "parts" | "nets">): NetNode[] {
  const parts = new Map((doc.parts ?? []).map((part) => [part.ref.toLowerCase(), part]))
  const nodeOf = new Map<string, NetNode>()

  const nodeAt = (address: string): NetNode | undefined => {
    const dot = address.lastIndexOf(".")
    const part = parts.get(address.slice(0, dot).trim().toLowerCase())
    const index = Number(address.slice(dot + 1))
    if (!part?.ports[index - 1]) return undefined
    const key = `${part.ref}.${index}`
    const known = nodeOf.get(key)
    if (known) return known
    const node: NetNode = { ports: [{ address: key, part, pin: part.pins?.[index - 1] ?? "" }], wires: [] }
    nodeOf.set(key, node)
    return node
  }

  for (const net of doc.nets ?? []) {
    const from = nodeAt(net.from)
    const to = nodeAt(net.to)
    if (!from || !to) continue
    from.wires.push(net.wire)
    if (from === to) continue
    from.ports.push(...to.ports)
    from.wires.push(...to.wires)
    for (const port of to.ports) nodeOf.set(port.address, from)
  }
  return [...new Set(nodeOf.values())]
}

/**
 * The volts a pin name commits to, if it names any.
 *
 * This is not decoration. `3V3` and `VIN 5V` are both "the positive end of something", and
 * wiring them to one rail shorts 3.3 V to 5 V — which damages hardware rather than merely
 * looking wrong on paper. A rule that reads pin names has to read all of what they say.
 */
export function voltsOf(pin: string | undefined): number | undefined {
  for (const token of pinTokens(pin)) {
    const match = /^([0-9]+)v([0-9]+)?$|^([0-9]+(?:\.[0-9]+)?)v$/.exec(token)
    if (!match) continue
    // `3v3` is 3.3 V written the way it is silkscreened; `3.3v` and `5v` are the plain forms.
    if (match[1]) return Number(match[2] ? `${match[1]}.${match[2]}` : match[1])
    if (match[3]) return Number(match[3])
  }
  return undefined
}

/** `"GPIO21 SDA"` is two names for one pin: the pin proper, then what it is used for. */
export const pinTokens = (pin: string | undefined): string[] => (pin ?? "").toLowerCase().split(/[\s/,]+/).filter(Boolean)
