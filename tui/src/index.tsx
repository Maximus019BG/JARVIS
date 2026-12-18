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
      const { runHeadless } = await import("./cli/headless.ts")
      const { trustNotice } = await import("./config/discover.ts")
      const notice = trustNotice()
      if (notice) process.stderr.write(`${notice}\n`)
      await runHeadless({
        config,
        prompt: args.join(" "),
        model: flags.model,
        agent: flags.agent,
        yes: flags.yes,
        session: flags.session,
        resume: flags.continue,
      })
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
    process.stderr.write(`jarvis: ${known || error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
