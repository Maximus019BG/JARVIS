import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { credentialsPath, isPaired, writeCredentials } from "../src/blueprint/credentials.ts"
import { parseEffort } from "../src/agent/agent.ts"
import { loadConfig } from "../src/config/config.ts"
import { BUILTIN_COMMANDS } from "../src/extend/command.ts"
import { runCommand } from "../src/ui/builtin-commands.ts"

// The CLI subcommands that also work inside the TUI (#79). Each reuses the CLI function, so
// these check the wiring and the TUI-only parts (confirmation, notes), not the logic twice.
const run = (name: string, args = "", extra: Record<string, unknown> = {}) => {
  const notes: { text: string; level?: string }[] = []
  const deps = {
    turn: { note: (text: string, level?: string) => notes.push({ text, level }) },
    config: {},
    cwd: process.cwd(),
    ...extra,
  }
  runCommand({ name, description: "", kind: "builtin" }, args, deps as never)
  return notes
}

const seed = () =>
  writeCredentials({ baseUrl: "https://jarvis.example", deviceId: "dev_cmd", token: "jvd_secret_token", workstationId: "ws_cmd" })

afterEach(() => rmSync(credentialsPath, { force: true }))

describe("CLI subcommands as slash commands", () => {
  test("each is registered, so / completion and the palette list it", () => {
    const names = BUILTIN_COMMANDS.map((command) => command.name)
    for (const name of ["device", "unpair", "config", "init", "wake-models"]) expect(names).toContain(name)
  })

  test("/device shows the pairing without the whole token", () => {
    expect(run("device")[0]!.text).toContain("not paired")
    seed()
    const [note] = run("device")
    expect(note!.text).toContain("dev_cmd")
    expect(note!.text).toContain("ws_cmd")
    expect(note!.text).not.toContain("jvd_secret_token")
  })

  test("/unpair asks first, and only /unpair yes forgets the device", () => {
    seed()
    expect(run("unpair")[0]!.text).toContain("/unpair yes")
    expect(isPaired()).toBe(true)
    const [note] = run("unpair", "yes")
    expect(note!.text).toContain("Revoke it under Settings → Devices")
    expect(existsSync(credentialsPath)).toBe(false)
  })

  test("/init scaffolds .jarvis in the cwd and is safe to run twice", () => {
    const cwd = mkdtempSync(join(tmpdir(), "jarvis-init-"))
    expect(run("init", "", { cwd })[0]!.text).toContain("created .jarvis/agents/example.md")
    expect(existsSync(join(cwd, ".jarvis", "commands", "example.md"))).toBe(true)
    expect(run("init", "", { cwd })[0]!.text).toContain("already set up")
  })

  test("/config lists what loaded", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "jarvis-config-"))
    const notes = run("config", "", { cwd, config: loadConfig(cwd) })
    await Bun.sleep(200)
    expect(notes[0]!.text).toContain("agents:")
    expect(notes[0]!.text).toContain("/device")
  })
})

describe("/effort (#74)", () => {
  test("levels parse, max is xhigh, default clears, junk is refused", () => {
    expect(parseEffort("High")).toBe("high")
    expect(parseEffort("max")).toBe("xhigh")
    expect(parseEffort("default")).toBeNull()
    expect(parseEffort("turbo")).toBeUndefined()
  })

  test("bare /effort opens the picker; a level sets it; a typo changes nothing", () => {
    const picked: string[] = []
    const set: unknown[] = []
    const extra = { openPicker: (kind: string) => picked.push(kind), setEffort: (level: unknown) => set.push(level) }
    run("effort", "", extra)
    expect(picked).toEqual(["effort"])
    expect(run("effort", "max", extra)[0]!.text).toContain("xhigh")
    expect(run("effort", "default", extra)[0]!.text).toContain("provider default")
    expect(run("effort", "turbo", extra)[0]!.level).toBe("error")
    expect(set).toEqual(["xhigh", undefined])
  })
})
