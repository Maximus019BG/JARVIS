import { describe, expect, test } from "bun:test"
import { checkDoc, formatReport } from "../src/blueprint/check.ts"
import { netlist } from "../src/blueprint/netlist.ts"
import { applyOps, type Op } from "../src/blueprint/ops.ts"
import { emptyDoc, type BlueprintDoc } from "../src/blueprint/schema.ts"

const place = (symbol: string, label: string, x: number, y: number): Op => ({ op: "place", symbol, label, at: [x, y] })
const wire = (from: string, to: string): Op => ({ op: "connect", from, to })
/** One batch, as the agent sends it: the named wires go in before auto-wiring looks for loose pins. */
const draw = (...ops: Op[]): BlueprintDoc => applyOps(emptyDoc("iot", [0, 0, 600, 400]), ops).doc

const wireBetween = (doc: BlueprintDoc, a: string, b: string) =>
  doc.nets.find((net) => (net.from === a && net.to === b) || (net.from === b && net.to === a))!.wire
const findings = (doc: BlueprintDoc) => checkDoc(doc, "iot").findings.filter((finding) => finding.severity !== "info")
/** The findings the wires cause: everything but the general "no dimensions" and layout ones. */
const wiring = (doc: BlueprintDoc) => {
  const general = new Set(checkDoc(doc, "general").findings.map((finding) => finding.message))
  return findings(doc).filter((finding) => !general.has(finding.message))
}
const unchecked = (doc: BlueprintDoc) => checkDoc(doc, "iot").unchecked.map((entry) => entry.why).join("\n")

const esp = place("iot/esp32-devkit", "U1 | v=3.3", 100, 100) // 1 3V3, 2 GND, 3 SDA, 4 SCL, 9 VIN 5V, 10 GND
const bme = (note = " | v=3.3") => place("iot/bme280", `U2${note}`, 300, 100) // 1 VCC, 2 GND, 3 SCL, 4 SDA

describe("netlist", () => {
  test("joins pairs into nodes, whatever order and case they come in", () => {
    const doc = draw(place("resistor", "R1", 50, 50), place("resistor", "R2", 150, 50), place("resistor", "R3", 250, 50))
    const nets = [["R1.1", "R2.1"], ["R3.1", "R3.2"], ["r2.1", "R3.1"]].map(([from, to], i) => ({ id: `n${i}`, from: from!, to: to!, wire: `w${i}` }))
    const nodes = netlist({ parts: doc.parts, nets })
    expect(nodes).toHaveLength(1)
    expect(nodes[0]!.ports.map((port) => port.address).sort()).toEqual(["R1.1", "R2.1", "R3.1", "R3.2"])
    expect(nodes[0]!.wires.sort()).toEqual(["w0", "w1", "w2"])
  })

  test("a net to a part that is not there joins nothing", () => {
    expect(netlist({ parts: [], nets: [{ id: "n1", from: "U1.1", to: "U2.1", wire: "w1" }] })).toEqual([])
  })
})

describe("iot wiring checks", () => {
  test("a correct ESP32 and BME280 has nothing to report", () => {
    const doc = draw(esp, bme(), wire("U1.1", "U2.1"), wire("U1.2", "U2.2"), wire("U1.3", "U2.4"), wire("U1.4", "U2.3"))
    expect(wiring(doc)).toEqual([])
    expect(checkDoc(doc, "iot").findings.filter((finding) => finding.severity === "error")).toEqual([])
  })

  test("3V3 wired to its own GND is one short, and points at the wire", () => {
    const doc = draw(esp, wire("U1.1", "U1.2"))
    expect(wiring(doc)).toEqual([{ severity: "error", id: wireBetween(doc, "U1.1", "U1.2"), message: "short circuit: U1 3V3 is wired to U1 GND" }])
  })

  test("a short made through a third part names the wire that closed it", () => {
    const doc = draw(esp, bme(), wire("U1.1", "U2.1"), wire("U1.2", "U2.2"), wire("U2.1", "U2.2"))
    const short = wiring(doc).filter((finding) => finding.message.startsWith("short"))
    expect(short).toHaveLength(1)
    expect(short[0]!.id).toBe(wireBetween(doc, "U2.1", "U2.2"))
  })

  test("the IoT ground marker counts as ground although its symbol names no pin", () => {
    const doc = draw(esp, place("iot/ground", "G1", 100, 250), wire("U1.1", "G1.1"))
    expect(wiring(doc).map((finding) => finding.message)).toContain("short circuit: U1 3V3 is wired to G1")
  })

  test("two named voltages on one wire", () => {
    const doc = draw(esp, place("iot/rfid-rc522", "U3", 300, 100), wire("U1.9", "U3.1"), wire("U1.10", "U3.2"))
    expect(wiring(doc)).toEqual([
      { severity: "error", id: wireBetween(doc, "U1.9", "U3.1"), message: "two voltages on one wire: U1 VIN 5V (5 V) is joined to U3 3V3 (3.3 V)" },
    ])
  })

  test("5 V on a part labelled 3.3 V, from a board pin or a labelled rail", () => {
    const fromPin = draw(esp, bme(), wire("U1.9", "U2.1"), wire("U1.10", "U2.2"))
    expect(wiring(fromPin)).toEqual([
      { severity: "error", id: wireBetween(fromPin, "U1.9", "U2.1"), message: "U2 is a 3.3 V part on 5 V from U1 VIN 5V" },
    ])
    for (const [symbol, label] of [["iot/supply-rail", "+5V"], ["electrical/supply-plus", "P1 | v=5"]] as const) {
      const fromRail = draw(bme(), place(symbol, label, 300, 40), place("iot/ground", "G1", 300, 200), wire("U2.2", "G1.1"), ...(symbol === "iot/supply-rail" ? [wire(`${label}.1`, "U2.1")] : []))
      expect(wiring(fromRail).map((finding) => finding.message)).toEqual([expect.stringContaining("U2 is a 3.3 V part on 5 V")])
    }
  })

  test("without v= the part's voltage is listed as not checked", () => {
    const doc = draw(esp, bme(""), wire("U1.9", "U2.1"), wire("U1.10", "U2.2"))
    expect(wiring(doc)).toEqual([])
    expect(unchecked(doc)).toContain("U2 has no plain v= number in its label, so its supply voltage was not checked")
  })

  test("SDA wired to SCL, but not the RC522's SDA, which is a chip select", () => {
    const swapped = draw(esp, bme(), wire("U1.1", "U2.1"), wire("U1.2", "U2.2"), wire("U1.3", "U2.3"))
    expect(wiring(swapped)).toEqual([
      { severity: "error", id: wireBetween(swapped, "U1.3", "U2.3"), message: "I2C lines swapped or shorted: U1 GPIO21 SDA is wired to U2 SCL" },
    ])
    const select = draw(esp, place("iot/rfid-rc522", "U3", 300, 100), wire("U1.1", "U3.1"), wire("U1.2", "U3.2"), wire("U1.6", "U3.6"))
    expect(wiring(select)).toEqual([])
  })

  test("TX to TX is a warning, TX to RX is not", () => {
    const gps = place("iot/gps-neo6m", "U4", 300, 100) // 1 VCC, 2 RX, 3 TX, 4 GND
    const pico = place("iot/rpi-pico", "U1", 100, 100) // 1 3V3, 2 GND, 3 TX, 4 RX
    const power = [wire("U1.1", "U4.1"), wire("U1.2", "U4.4")]
    const wrong = draw(pico, gps, ...power, wire("U1.3", "U4.3"))
    expect(wiring(wrong)).toMatchObject([{ severity: "warning", id: wireBetween(wrong, "U1.3", "U4.3") }])
    expect(wiring(draw(pico, gps, ...power, wire("U1.3", "U4.2"), wire("U1.4", "U4.3")))).toEqual([])
  })

  test("a powered module with no ground is an error; a board that may be on USB is a warning", () => {
    const doc = draw(esp, bme(), wire("U1.1", "U2.1"))
    expect(wiring(doc).map((finding) => [finding.severity, finding.message.split(" ")[0]])).toEqual([["error", "U2"], ["warning", "U1"]])
    expect(wiring(doc)[0]!.id).toBe(wireBetween(doc, "U1.1", "U2.1"))
  })

  test("a relay contact on 12 V, two LEDs in series and a motor supply are fine", () => {
    const doc = draw(
      esp,
      place("iot/relay-1ch", "K1 | v=5", 300, 100), // 1 VCC, 2 GND, 3 IN, 4 COM
      place("electrical/supply-plus", "12V", 300, 300),
      place("electrical/led", "D1", 450, 100),
      place("electrical/led", "D2", 500, 100),
      place("iot/driver-a4988", "U5 | v=3.3", 100, 300), // 1 VMOT, 2 GND, 3 VDD
      wire("U1.9", "K1.1"), wire("U1.10", "K1.2"), wire("12V.1", "K1.4"),
      wire("K1.5", "D1.1"), wire("D1.2", "D2.1"), wire("D2.2", "K1.2"),
      wire("12V.1", "U5.1"), wire("U5.2", "K1.2"), wire("U5.3", "U1.1"),
    )
    expect(wiring(doc)).toEqual([])
  })

  test("the no-GND finding points at the part's own wire on a shared rail", () => {
    const u3 = place("iot/bme280", "U3 | v=3.3", 300, 250)
    const doc = draw(esp, bme(), u3, wire("U1.1", "U2.1"), wire("U1.1", "U3.1"), wire("U1.2", "U2.2"))
    expect(wiring(doc)).toMatchObject([{ message: expect.stringContaining("U3 has VCC wired but no GND"), id: wireBetween(doc, "U1.1", "U3.1") }])
  })

  test("a pin that takes a range is fine inside it and an error outside it", () => {
    const rail = (label: string, symbol: string, vcc: number, gnd: number) =>
      wiring(
        draw(
          place(symbol, "M1", 100, 100), place("electrical/supply-plus", label, 300, 60), place("electrical/ground", "G1", 300, 200),
          wire("M1." + vcc, `${label.split(" ")[0]}.1`), wire("M1." + gnd, "G1.1"),
        ),
      ).map((finding) => finding.message)
    const pins = (symbol: string, vcc: string) => {
      const part = draw(place(symbol, "M1", 100, 100)).parts[0]!
      return [part.pins!.indexOf(vcc) + 1, part.pins!.indexOf("GND") + 1] as const
    }
    const [l298, pico, sim] = [pins("iot/driver-l298n", "12V"), pins("iot/rpi-pico", "VSYS 5V"), pins("iot/gsm-sim800", "VCC 4V")]
    expect(rail("9V", "iot/driver-l298n", ...l298)).toEqual([])
    expect(rail("BAT | v=3.7", "iot/rpi-pico", ...pico)).toEqual([])
    expect(rail("BAT | v=3.7", "iot/gsm-sim800", ...sim)).toEqual([])
    expect(rail("12V", "iot/rpi-pico", ...pico)).toEqual([expect.stringContaining("VSYS 5V (1.8 to 5.5 V)")])
    expect(rail("5V", "iot/gsm-sim800", ...sim)).toEqual([expect.stringContaining("two voltages")])
  })

  test("v= wins over a rail's name, and may carry its unit", () => {
    const relay = (label: string) => draw(place("iot/relay-1ch", "K1 | v=5V", 300, 100), place("electrical/supply-plus", label, 300, 300), place("electrical/ground", "G1", 200, 300))
    expect(wiring(relay("5V2 | v=5"))).toEqual([])
    expect(wiring(relay("12V")).map((finding) => finding.message)).toEqual(["K1 is a 5 V part on 12 V from 12V +"])
  })

  test("a 12 V rail that auto-wiring took to a relay's loose VCC is caught", () => {
    const doc = draw(place("iot/relay-1ch", "K1 | v=5", 300, 100), place("electrical/supply-plus", "12V", 300, 300), place("electrical/ground", "G1", 200, 300))
    expect(wiring(doc).map((finding) => finding.message)).toEqual(["K1 is a 5 V part on 12 V from 12V +"])
  })

  test("wired parts whose symbols name no pins are listed together, and loose ones are not", () => {
    const doc = draw(esp, place("resistor", "R1", 300, 50), place("resistor", "R2", 300, 100), place("resistor", "R3", 500, 300), wire("U1.5", "R1.1"), wire("R1.2", "R2.1"))
    expect(unchecked(doc)).toContain("R1, R2: the symbols have no pin names")
    expect(formatReport("s", "iot", checkDoc(doc, "iot"))).toContain("NOT CHECKED")
  })

  test("only the iot check follows the wires", () => {
    const doc = draw(esp, wire("U1.1", "U1.2"))
    for (const domain of ["general", "electrical", "building"] as const) {
      expect(checkDoc(doc, domain).findings.some((finding) => finding.message.includes("short"))).toBe(false)
    }
  })
})
