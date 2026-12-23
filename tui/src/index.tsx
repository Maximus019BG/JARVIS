#!/usr/bin/env bun
import { pairArgs } from "./cli/pair-flow.ts"
import { ConfigError, loadConfig } from "./config/config.ts"
import { ProviderError, defaultModelID, listModels } from "./agent/provider.ts"
import { withHostedFallback } from "./agent/hosted.ts"

/** Hardcoded because a compiled binary has no package.json to read. */
export const VERSION = "0.1.0"

const HELP = `jarvis — terminal coding agent

usage:
  jarvis                       start the interactive TUI
  jarvis run <prompt...>       run one prompt headlessly and print the result
                               (exits 1 when the run fails; text after -- is always prompt)
  jarvis work [--root <dir>]   run automation agent jobs from the cloud in this directory
                               (tool calls that would ask are refused; -y approves them)
  jarvis trust [dir]           load this repo's jarvis.jsonc and .jarvis/ (plugins, tools, …)
  jarvis trust --list          show trusted directories
  jarvis init                  scaffold .jarvis and make this directory a code project
  jarvis models                list configured models
  jarvis config                show config files, agents, tools, skills and plugins
  jarvis pair [email] [url]    pair this device with the jarvis cloud
  jarvis unpair                forget this device's pairing (add -y to confirm)
  jarvis device                show this device's pairing
  jarvis pi [blueprint]        draw with your hands onto a projector
  jarvis pi calibrate          align the camera to the projected sheet
  jarvis pi models             download the hand-tracking models
  jarvis wake models [phrase]  download the wake-word models (default hey_jarvis)
  jarvis voice models          download the speaker-identification model (~100 MB)
  jarvis voice enrol <name>    teach it your voice
  jarvis voice test            score your voice against everyone enrolled
  jarvis voice list / forget <name>

pi options:
  --source <rpicam|webcam|script|replay>   frame source (default rpicam)
  --replay <file>              NDJSON capture to replay
  --port <n>                   projector server port (default 7331)
  --width/--height/--fps       camera format (default 640x480@30)

run options:
  --json                       print one JSON object: ok, text, error, usage, tools, …

options:
  -m, --model <provider/model> override the model
  -a, --agent <name>           override the agent
  -c, --continue               resume the most recent session in this directory
  -s, --session <id>           resume a specific session
  -y, --yes                    auto-approve tool permissions (run, work)
  -h, --help                   show this help
  -v, --version                show the version
`

type Flags = {
  model?: string
  agent?: string
  session?: string
  continue: boolean
  yes: boolean
  help: boolean
  version: boolean
  rest: string[]
}

export function parseArgs(argv: string[]): Flags {
  const flags: Flags = { continue: false, yes: false, help: false, version: false, rest: [] }
  const takesValue: Record<string, "model" | "agent" | "session"> = {
    "-m": "model",
    "--model": "model",
    "-a": "agent",
    "--agent": "agent",
    "-s": "session",
    "--session": "session",
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    // Everything after it is text, `-y` included. The marker stays in for `runArgs` to find.
    if (arg === "--") {
      flags.rest.push(...argv.slice(i))
      break
    }
    const key = takesValue[arg]
    if (key) {
      const value = argv[++i]
      if (!value) throw new Error(`${arg} requires a value`)
      flags[key] = value
    } else if (arg === "-c" || arg === "--continue") flags.continue = true
    else if (arg === "-y" || arg === "--yes") flags.yes = true
    else if (arg === "-h" || arg === "--help") flags.help = true
    else if (arg === "-v" || arg === "--version") flags.version = true
    else flags.rest.push(arg)
  }
  return flags
}

/** Splits what follows `jarvis run` into its own options and the prompt. */
export function runArgs(args: string[]): { json: boolean; prompt: string } {
  const end = args.indexOf("--")
  const words = end === -1 ? args : args.slice(0, end)
  // A quoted prompt may well start with dashes; an option never has a space in it.
  const isOption = (word: string) => /^--\S+$/.test(word)
  const unknown = words.find((word) => isOption(word) && word !== "--json")
  if (unknown) throw new Error(`unknown option ${unknown} — put -- before the prompt if it is part of the text`)
  const prompt = [...words.filter((word) => !isOption(word)), ...(end === -1 ? [] : args.slice(end + 1))]
  return { json: words.includes("--json"), prompt: prompt.join(" ") }
}

/** `run --json` promises JSON on stdout even when it fails before there is a run to report on. */
const wantsJson = (argv: string[]) => {
  const options = argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv
  return options.includes("run") && options.includes("--json")
}

async function main() {
  const flags = parseArgs(process.argv.slice(2))
  if (flags.version) {
    process.stdout.write(`jarvis ${VERSION}\n`)
    return
  }
  if (flags.help) {
    process.stdout.write(HELP)
    return
  }
  const [command, ...args] = flags.rest
  // One line covers every subcommand, and it happens before anything can call the throwing
  // `defaultModelID` — which is why the fallback cannot live in the UI.
  const config = withHostedFallback(loadConfig())

  switch (command) {
    case "init": {
      const { initReport } = await import("./cli/init.ts")
      process.stdout.write(`${initReport()}\n`)
      return
    }
    case "config": {
      const { configReport } = await import("./cli/config-report.ts")
      const { text, errors } = await configReport(config, process.cwd())
      process.stdout.write(`${text}\n`)
      for (const error of errors) process.stderr.write(`\nwarning: ${error}\n`)
      return
    }
    case "models": {
      const models = listModels(config)
      if (models.length === 0) {
        process.stdout.write("no models configured — add a `provider` entry to jarvis.jsonc\n")
        return
      }
      const active = flags.model ?? defaultModelID(config)
      for (const model of models) {
        process.stdout.write(`${model.id === active ? "*" : " "} ${model.id}\n`)
      }
      return
    }
    case "pair": {
      const { pair } = await import("./cli/pair.ts")
      // Name defaults to the hostname; it is renameable on the web approval screen.
      await pair({ configCloud: config.cloud, ...pairArgs(args) })
      return
    }
    case "unpair": {
      const { unpair } = await import("./cli/pair.ts")
      process.stdout.write(`${unpair({ yes: flags.yes })}\n`)
      return
    }
    case "device": {
      const { showDevice } = await import("./cli/pair.ts")
      process.stdout.write(`${showDevice()}\n`)
      return
    }
    case "wake": {
      const { downloadWakeModels } = await import("./voice/wake-models.ts")
      // `jarvis wake models hey_mycroft` — "models" is the only subcommand, so anything else
      // positional is the phrase, falling back to whatever the config already asks for.
      const phrase =
        args.find((arg) => !arg.startsWith("-") && arg !== "models") ?? config.voice?.wake?.phrase ?? "hey_jarvis"
      const ok = await downloadWakeModels(phrase, (line, level) =>
        (level === "error" ? process.stderr : process.stdout).write(`${line}\n`),
      )
      if (!ok) process.exitCode = 1
      return
    }
    case "voice": {
      const { runVoice } = await import("./cli/voice.ts")
      const positional = args.filter((arg) => !arg.startsWith("-"))
      await runVoice({ config, action: positional[0], name: positional[1] })
      return
    }
    case "pi": {
      const { runPi } = await import("./pi/index.ts")
      const flag = (name: string) => {
        const found = flags.rest.find((arg) => arg.startsWith(`--${name}=`))
        if (found) return found.split("=")[1]
        const index = flags.rest.indexOf(`--${name}`)
        return index >= 0 ? flags.rest[index + 1] : undefined
      }
      const sub = args.find((arg) => !arg.startsWith("--"))
      const source = (flag("source") ?? "rpicam") as "rpicam" | "webcam" | "script" | "replay"
      const width = Number(flag("width") ?? 640)
      const height = Number(flag("height") ?? 480)
      const fps = Number(flag("fps") ?? 30)
      await runPi({
        config,
        // `calibrate` and `models` are modes, not blueprint names.
        blueprint: sub && !["calibrate", "models"].includes(sub) ? sub : "sketch",
        port: Number(flag("port") ?? 7331),
        source,
        replayPath: flag("replay"),
        camera: { width, height, fps },
        calibrateOnly: sub === "calibrate",
        modelsOnly: sub === "models",
      })
      return
    }
    case "run": {
      const { json, prompt } = runArgs(args)
      // Plugins and custom tools run in this process, and stdout is for the report alone.
      if (json) console.log = console.info = console.debug = console.error
      const { jsonReport, runHeadless } = await import("./cli/headless.ts")
      const { trustNotice } = await import("./config/discover.ts")
      const notice = trustNotice()
      if (notice) process.stderr.write(`${notice}\n`)
      const result = await runHeadless({
        config,
        prompt,
        json,
        model: flags.model,
        agent: flags.agent,
        yes: flags.yes,
        session: flags.session,
        resume: flags.continue,
      })
      if (json) process.stdout.write(`${jsonReport(result)}\n`)
      if (result.error || result.interrupted) process.exitCode = 1
      return
    }
    case "work": {
      const { work } = await import("./cli/work.ts")
      const index = flags.rest.indexOf("--root")
      const root = flags.rest.find((arg) => arg.startsWith("--root="))?.split("=")[1] ?? (index >= 0 ? flags.rest[index + 1] : undefined)
      await work({ config, root, yes: flags.yes })
      return
    }
    case "trust": {
      const { defaultTrustTarget, trust, trustedDirs } = await import("./config/discover.ts")
      if (args[0] === "--list") {
        process.stdout.write(`${trustedDirs().join("\n") || "nothing trusted yet"}\n`)
        return
      }
      process.stdout.write(`trusted ${trust(args[0] ?? defaultTrustTarget())}\n`)
      return
    }
    case undefined: {
      const { startTui } = await import("./ui/start.tsx")
      await startTui({ config, model: flags.model, agent: flags.agent, session: flags.session, resume: flags.continue })
      return
    }
    default:
      throw new Error(`unknown command "${command}" — try jarvis --help`)
  }
}

if (import.meta.main) {
  main().catch((error) => {
    const known = error instanceof ConfigError || error instanceof ProviderError
    const message: string = known || error instanceof Error ? error.message : String(error)
    process.stderr.write(`jarvis: ${message}\n`)
    if (wantsJson(process.argv.slice(2))) {
      process.stdout.write(`${JSON.stringify({ ok: false, text: "", error: message, tools: [] })}\n`)
    }
    process.exit(1)
  })
}
