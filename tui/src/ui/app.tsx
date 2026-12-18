import { rmSync } from "node:fs"
import type { ScrollBoxRenderable } from "@opentui/core"
import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { DEFAULT_AGENT, loadAgents, resolveAgent } from "../agent/agent-def.ts"
import { withHostedFallback } from "../agent/hosted.ts"
import { forgetProvider, listModels } from "../agent/provider.ts"
import { claimPrompt } from "../agent/remote-prompt.ts"
import { deleteSession, type Session, type SessionHeader } from "../agent/session.ts"
import { loadConfig, type Config } from "../config/config.ts"
import { describe, matches, type Action, type Keymap } from "../config/keybinds.ts"
import { loadTheme, type Theme } from "../config/theme.ts"
import { loadCommands, parseCommandLine } from "../extend/command.ts"
import type { Extensions } from "../extend/extensions.ts"
import type { McpSession } from "../extend/mcp.ts"
import { discoverModels, discoveryArgs } from "../agent/model-discovery.ts"
import { testProvider, testWillInstall } from "../agent/provider-test.ts"
import { credentialsPath, isPaired, readCredentials, writeCredentials, type Credentials } from "../blueprint/credentials.ts"
import { emptyDoc } from "../blueprint/schema.ts"
import { blueprintRoot, exists, safeName, writeDoc } from "../blueprint/store.ts"
import { applyWrites, checkEntry, checkMerged } from "../config/provider-plan.ts"
import { providerHealth } from "../config/provider-status.ts"
import { globalConfigFile, persistConfig } from "../config/persist.ts"
import { KEY_HELP, runCommand } from "./builtin-commands.ts"
import { testPanel, testPendingPanel } from "./provider-command.ts"
import {
  beginSetup,
  backStep,
  draftEntry,
  planWrites,
  stepSpec,
  submitStep,
  switchKeyMode,
  toggleModel,
  type Draft,
  type Setup,
  type SetupCtx,
} from "./provider-setup.ts"
import { useVim } from "./vim.ts"
import { Activity } from "./components/activity.tsx"
import { BlueprintEditor } from "./components/blueprint-editor.tsx"
import { BlueprintPane } from "./components/blueprint-view.tsx"
import { CalibrateView } from "./components/calibrate-view.tsx"
import { VisionView, type VisionMode } from "./components/vision-view.tsx"
import { GLYPHS, useGestures } from "./use-gestures.ts"
import { onCameraNotice, setCameraOverride } from "../pi/camera.ts"
import { deleteItem, type Taught } from "../pi/items-client.ts"
import { clip, tail, PermissionPrompt, Picker, type Choice } from "./components/dialog.tsx"
import { Wizard, type TestState } from "./components/wizard.tsx"
import { PairWizard } from "./components/pair-wizard.tsx"
import {
  backStep as backPairStep,
  beginPair,
  stepSpec as pairStepSpec,
  submitStep as submitPairStep,
  type Pair,
  type PairCtx,
} from "./pair-setup.ts"
import {
  defaultDeviceName,
  fingerprint,
  PairCancelled,
  platformLabel,
  pollForToken,
  requestCode,
  type CodeResponse,
} from "../cli/pair-flow.ts"
import { Editor, type EditorHandle } from "./components/editor.tsx"
import { Messages } from "./components/messages.tsx"
import { Status } from "./components/status.tsx"
import { listen, type Recording } from "./voice.ts"
import { Suggestions } from "./components/suggestions.tsx"
import { Toasts, useToasts } from "./components/toast.tsx"
import { Panel, panelBody, type PanelContent } from "./components/panel.tsx"
import { tutorialContent } from "./tutorial.ts"
import { Welcome } from "./components/welcome.tsx"
import { gitEmail, readGit } from "./git.ts"
import { findPreset, HOSTED_PRESET_ID } from "./provider-presets.ts"
import type { MotionLevel } from "./motion.ts"
import { ADD_PROVIDER, listFiles, pickerChoices, PICKER_TITLES, type PickerKind } from "./pickers.ts"
import { completion, suggest, type Suggestion } from "./suggest.ts"
import { activeBlueprint, type Item, type Note } from "./transcript.ts"
import { errorMessage, type Effort } from "../agent/agent.ts"
import type { BootRow } from "./boot.ts"
import { play } from "./sound.ts"
import { listenForWake, onnxWakeSource, type WakeListener } from "../voice/wake.ts"
import { DictationError, dictate, type Heard } from "../voice/dictate.ts"
import { embedder, type Embedder } from "../voice/embedder.ts"
import { identify, loadVoices } from "../voice/speaker.ts"
import { missingWakeModels } from "../voice/wake-models.ts"
import { useTurn } from "./use-turn.ts"

export type AppProps = {
  config: Config
  cwd: string
  session: Session
  mcp: McpSession
  extensions: Extensions
  /** Startup warnings and first-run guidance, shown as notes in the transcript. */
  notes: string[]
  theme: Theme
  motion: MotionLevel
  keymap: Keymap
  model?: string
  agent?: string
  /** Nothing is configured, so open the provider flow on the first paint. */
  autoSetup?: boolean
  /** First run on an unpaired machine: open the pairing flow before asking for a key. */
  autoPair?: boolean
  /** The startup sweep, gathered before the first paint and shown above an empty prompt. */
  boot?: BootRow[]
  /** The previous session in this directory, so a new one can pick up the thread. */
  previous?: SessionHeader
}

const SCROLL_LINES = 10
const QUIT_WINDOW_MS = 2000
/** How often an idle session asks the cloud whether anybody typed something for it. */
const STEER_POLL_MS = 5000
/** How long the status line acknowledges an auto-copied selection. */
const COPIED_MS = 1500
/**
 * Columns the transcript keeps whatever the terminal's size — narrow enough that a quarter of
 * an ordinary 120-column terminal clears it, wide enough that prose still wraps into
 * sentences rather than one word a line.
 */
const MIN_CHAT = 30
/** Below this there is not enough resolution left for the drawing to be worth the columns. */
const MIN_PANE = 24
/** The drawing's share of the width when there is enough of it to go round. */
const PANE_SHARE = 0.75

/**
 * How the terminal's width is divided between the drawing and the transcript.
 *
 * The drawing takes three quarters. It is the thing being worked on, and it is the thing a
 * terminal is worst at showing — braille packs two dots into every column, so a column taken
 * from the picture is resolution genuinely lost, while the transcript only wraps. An earlier
 * version capped the pane at 48 columns, which meant a wide terminal spent all its extra room
 * on the chat and the drawing stayed as cramped at 200 columns as at 80.
 *
 * The floor is on the transcript rather than on the share: a quarter of a narrow terminal is
 * not readable, so the chat keeps `MIN_CHAT` and the pane takes what is left. Below both
 * minimums together there is no split worth making and the caller shows the drawing
 * fullscreen instead.
 */
export function splitWidth(width: number): { paneWidth: number; paneFits: boolean } {
  return {
    paneWidth: Math.max(MIN_PANE, Math.min(Math.floor(width * PANE_SHARE), width - MIN_CHAT)),
    paneFits: width >= MIN_PANE + MIN_CHAT,
  }
}

/** The actions `perform` handles, in the order the key handler tests them. */
const PERFORMED: Action[] = [
  "interrupt",
  "voice",
  "clear",
  "palette",
  "tutorial",
  "providerSetup",
  "modelPicker",
  "agentPicker",
  "sessionPicker",
  "filePicker",
  "newSession",
  "scrollUp",
  "scrollDown",
  "scrollHalfUp",
  "scrollHalfDown",
  "toggleReasoning",
  "blueprintView",
  "scrollBottom",
  "gestures",
]

export function App({ cwd, mcp, extensions, keymap, notes, motion, ...initial }: AppProps) {
  const { width, height } = useTerminalDimensions()
  /**
   * State, not a prop: adding a provider from inside the app writes the config file, and
   * everything downstream of it — the model picker's list, the turn's provider options — has to
   * see that without a restart. `reloadConfig` is the only writer.
   */
  const [config, setConfig] = useState(initial.config)
  const agents = useMemo(() => loadAgents(config, cwd), [config, cwd])
  const commands = useMemo(() => loadCommands(cwd), [cwd])
  // One filesystem walk per session; the picker and the `@` strip both read this list.
  const files = useMemo(() => listFiles(cwd), [cwd])

  const [theme, setTheme] = useState(initial.theme)
  const [agent, setAgent] = useState(initial.agent ?? DEFAULT_AGENT)
  const [model, setModel] = useState(
    // No providers configured is a valid first-run state; the note in the transcript
    // explains it, so show a placeholder instead of refusing to start.
    () =>
      initial.model ??
      agents[initial.agent ?? DEFAULT_AGENT]?.model ??
      // The last model switched to in the TUI, written back to the global config.
      config.model ??
      listModels(config)[0]?.id ??
      "no model",
  )
  /** `/effort`, for this session only; unset is the provider's default. */
  const [effort, setEffort] = useState<Effort | undefined>()
  const [picker, setPicker] = useState<PickerKind | null>(null)
  /**
   * Built once per open, not per render: the component re-renders on every keystroke while
   * you filter, and a listing that spawns git or walks the disk on each one is a visible stall.
   */
  const choices = useMemo(
    () => (picker ? pickerChoices(picker, { config, cwd, agents, commands, files }) : []),
    [agents, commands, config, cwd, files, picker],
  )
  /** Read-only overlay content: the tutorial, or /provider output. */
  const [panel, setPanel] = useState<PanelContent | null>(null)
  /**
   * The provider setup flow. A third overlay, mutually exclusive with the other two by
   * construction: `Modal` has no backdrop and a fixed zIndex, so two open at once interleave.
   */
  const [setup, setSetup] = useState<Setup | null>(null)
  /**
   * The pairing flow. A fourth overlay, mutually exclusive with the others for the same
   * reason: `Modal` has no backdrop and a fixed zIndex, so two open at once interleave.
   */
  const [pairing, setPairing] = useState<Pair | null>(null)
  /**
   * The live pairing, readable from inside the poll effect without making it a dependency.
   * The countdown rewrites `pairing` on a timer; depending on it there would restart the
   * request every tick.
   */
  const pairingRef = useRef<Pair | null>(null)
  pairingRef.current = pairing
  /** The issued code, kept out of state so a re-render cannot lose the device code. */
  const pendingCode = useRef<CodeResponse | null>(null)
  /** A preset the reader chose that needed pairing first, to resume once pairing lands. */
  const resumeSetupWith = useRef<string | null>(null)
  /** Models offered at the setup flow's model step, filled in asynchronously. */
  const [discovered, setDiscovered] = useState<{ loading: boolean; models: Choice[]; note?: string }>({
    loading: false,
    models: [],
  })
  /** The setup flow's connection test. Null means "not started for this draft". */
  const [tested, setTested] = useState<TestState | null>(null)
  /** Bumped to run the test again. A counter, because "retry" repeats a request that did not change. */
  const [attempt, setAttempt] = useState(0)
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null)
  const [selected, setSelected] = useState(0)
  const [quitting, setQuitting] = useState(false)
  /** Whether thinking blocks are unfolded. One switch for all of them — the transcript has no cursor to expand just one. */
  const [thinking, setThinking] = useState(false)
  /**
   * How much of the blueprint the agent is working on is on screen. One tri-state rather
   * than two switches: there are three things a reader wants — out of the way, beside the
   * transcript, or filling the terminal — and they are steps along one axis.
   */
  const [blueprintView, setBlueprintView] = useState<"hidden" | "pane" | "full">("hidden")
  /**
   * A blueprint opened with `/blueprint <name>`, and how long the transcript was then — so a
   * blueprint the agent touches afterwards takes over again, but one it touched before does not.
   */
  const [opened, setOpened] = useState<{ name: string; after: number }>()
  /** The camera overlay for /learn and /find, and the pairing it talks to. Another exclusive overlay. */
  const [vision, setVision] = useState<{ mode: VisionMode; credentials: Credentials; camera?: boolean } | null>(null)
  /** Bare `/forget`'s list of taught items to pick from. */
  const [forgetting, setForgetting] = useState<{ credentials: Credentials; items: Taught[] } | null>(null)
  /** Hand gestures as commands. The camera runs only while this is on. */
  const [gesturesOn, setGesturesOn] = useState(() => config.vision.autostart)
  /** Set once the pane has opened itself, so a reader who closed it is not reopened on. */
  const offered = useRef(false)
  /** Whether the arming press also killed a turn, so the hint can say both things happened. */
  const [interrupted, setInterrupted] = useState(false)
  /**
   * Prompts typed while a turn was running, in the order they were sent. Kept here rather
   * than in `useTurn` so nothing in the agent loop, the cost guard or the compaction path
   * has to learn that a queue exists.
   */
  const [queued, setQueued] = useState<string[]>([])
  /** Whether the mic is live, for the status line. */
  const [recording, setRecording] = useState(false)
  /**
   * The words heard so far, while streaming dictation is running. Shown in the status line
   * rather than written into the buffer: a partial transcript is a guess that gets rewritten,
   * and rewriting somebody's prompt under their cursor is not a thing to do to them.
   */
  const [heard, setHeard] = useState("")
  /**
   * The live recording, or `"starting"` while the recorder and the transcription model are
   * still being resolved. Resolving can install a provider package, which takes tens of
   * seconds, and a second press in that window must not open a second microphone.
   */
  const voice = useRef<Recording | "starting" | null>(null)
  /** The wake listener, so the pause effect below can reach it without restarting it. */
  const wakeRef = useRef<WakeListener | null>(null)
  /**
   * `toggleVoice` through a ref. The wake effect must not re-run — and re-open the microphone
   * — every time that callback is rebuilt, which is on every config or turn change.
   */
  const wakeToggle = useRef<() => void>(() => {})
  const { toasts, toast } = useToasts()
  // The agent checks out branches and edits files, so a value read once at startup goes stale
  // mid-session. Refreshed between turns instead: one spawn per turn, never during one.
  const [git, setGit] = useState(() => readGit(cwd))
  const showItems = useRef<(item?: string) => void>(() => {})

  const turn = useTurn({
    config,
    cwd,
    extensions,
    mcpTools: mcp.tools,
    session: initial.session,
    previous: initial.previous,
    notes,
    agent,
    model,
    effort,
    // Through a ref: `openVision` needs `turn`, which does not exist yet.
    showItems: (item) => showItems.current(item),
  })
  const editor = useRef<EditorHandle>(null)
  const scroll = useRef<ScrollBoxRenderable>(null)
  const history = useRef<string[]>([])
  // The agent and model as of the last switch. Key repeat batches several presses into one
  // React commit, so cycling has to read these rather than the state it is about to set.
  const activeAgent = useRef(agent)
  const activeModel = useRef(model)
  const browse = useRef({ index: -1, draft: "" })
  // A prompt claimed from the web app but not yet handed to `send`. A claim is spent
  // server-side, so this is the only copy that exists once the request has returned.
  const parked = useRef<{ session: string; prompt: string } | null>(null)

  // The config value is available before the first turn; the turn's value can also come
  // from the models.dev catalog, so it wins once a turn has actually resolved the model.
  const empty = turn.items.length === 0

  /**
   * The blueprint the agent is working on, and a token that changes whenever it may have
   * changed on disk.
   *
   * See `activeBlueprint` for why it is read out of the transcript rather than plumbed
   * through from the tools.
   */
  const blueprint = useMemo(
    () =>
      opened
        ? (activeBlueprint(turn.items.slice(opened.after)) ?? { name: opened.name, revision: opened.name })
        : activeBlueprint(turn.items),
    [turn.items, opened],
  )

  const blueprints = useMemo(() => blueprintRoot(config), [config])
  const { paneWidth, paneFits } = splitWidth(width)

  // Opens itself the first time the agent touches a blueprint — the point of the pane is
  // that a turn spent drawing is visible without being asked for. Once only: a reader who
  // closed it has said what they want.
  useEffect(() => {
    if (!blueprint || offered.current) return
    offered.current = true
    setBlueprintView(paneFits ? "pane" : "full")
  }, [blueprint, paneFits])
  const configured = useMemo(() => listModels(config).find((m) => m.id === model)?.contextLimit, [config, model])
  // Re-reads the config files to recover the `{env:…}` names behind the keys, so it is memoized
  // rather than computed per render.
  const health = useMemo(() => providerHealth(config, cwd), [config, cwd])
  const contextLimit = turn.contextLimit ?? configured
  const vim = useVim(editor, config.vim)

  useEffect(() => {
    if (turn.busy) return
    setGit(readGit(cwd))
  }, [turn.busy, cwd])

  /**
   * Sends the next type-ahead prompt once the turn that was running finishes. One per pass:
   * sending sets `busy` again, so the effect re-runs when that turn ends and takes the next.
   */
  useEffect(() => {
    if (turn.busy || turn.compacting || queued.length === 0) return
    const [next, ...rest] = queued
    setQueued(rest)
    turn.send(next!)
  }, [turn.busy, turn.compacting, queued, turn.send])

  /**
   * Prompts typed into the paired web app, run here.
   *
   * Only between turns — polling during one would interleave a second prompt into a running
   * agent loop — and only with `remoteSteering` on, because this is somebody else's keyboard
   * reaching this machine. What arrives goes through `send` like anything typed locally, so
   * the permission gate still stands in front of every tool call it provokes.
   *
   * A claimed prompt is spent server-side: the server has already marked it delivered and
   * will never hand it out again. So a request still in flight when this effect is torn down —
   * which happens every time a turn starts locally — parks its prompt rather than dropping it,
   * and the next idle run picks it up. Keyed by session, because the one outcome worse than
   * losing a prompt is running it in a conversation it was not written for.
   */
  useEffect(() => {
    if (!config.remoteSteering || turn.busy) return
    const id = turn.session.id
    let live = true

    const deliver = (prompt: string) => {
      if (!live) {
        parked.current = { session: id, prompt }
        return
      }
      parked.current = null
      turn.note("prompt from the web app")
      turn.send(prompt)
    }

    // Whatever a previous run parked goes before anything new is claimed. A prompt written
    // for a session that is no longer open cannot be delivered anywhere, so it is dropped
    // out loud rather than silently or into the wrong transcript.
    const held = parked.current
    if (held) {
      parked.current = null
      if (held.session === id) deliver(held.prompt)
      else turn.note(`a prompt from the web app was lost when session ${held.session} closed`, "error")
    }

    const timer = setInterval(() => {
      void claimPrompt(id).then((prompt) => {
        if (prompt) deliver(prompt)
      })
    }, STEER_POLL_MS)

    return () => {
      live = false
      clearInterval(timer)
    }
  }, [config.remoteSteering, turn.busy, turn.session.id, turn.send, turn.note])

  // An error note lands at the bottom of a transcript the user may have scrolled away from,
  // so it can go unseen for the rest of the turn. Toast the newest one as well.
  const lastError = useRef<Note | undefined>(undefined)
  useEffect(() => {
    const isError = (item: Item): item is Note => item.kind === "note" && item.level === "error"
    const latest = turn.items.findLast(isError)
    if (!latest || latest === lastError.current) return
    lastError.current = latest
    toast(latest.text, "error")
  }, [turn.items, toast])

  /**
   * Selecting text copies it, the way a terminal's own primary selection works — reaching
   * for a copy key after highlighting a path or an error is pure friction. OSC 52 so it
   * reaches the real clipboard even over ssh.
   */
  const renderer = useRenderer()
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    const onSelection = () => {
      const selection = renderer.getSelection()
      // Fires continuously while dragging; only the finished selection is worth copying.
      if (!selection || selection.isDragging) return
      const text = selection.getSelectedText()
      if (!text) return
      if (!renderer.copyToClipboardOSC52(text)) return
      setCopied(true)
      setTimeout(() => setCopied(false), COPIED_MS)
    }
    renderer.on("selection", onSelection)
    return () => void renderer.off("selection", onSelection)
  }, [renderer])

  /** The one place a model is switched, so no caller can leave the ref behind the state. */
  const selectModel = useCallback(
    (value: string) => {
      activeModel.current = value
      setModel(value)
      // A switch is a preference, not a per-session whim: the next start opens on it.
      try {
        persistConfig(globalConfigFile(), ["model"], value)
      } catch (error) {
        toast(`could not save model: ${errorMessage(error)}`, "warn")
      }
    },
    [toast],
  )

  /**
   * Re-reads the config from disk after something in the app has written to it.
   *
   * This is what makes "add a provider" work without a restart. Every consumer of `config`
   * already lists it as a dependency, so a new object identity is enough: the model picker's
   * list, the context-limit lookup, `useTurn`'s send, and the agent definitions all re-derive.
   *
   * `mcp` and `extensions` are deliberately *not* refreshed — they are loaded once at startup
   * and a provider write cannot affect them. Reloading them would tear down live MCP sessions
   * for nothing.
   */
  const reloadConfig = useCallback(
    (changed?: string) => {
      try {
        const next = withHostedFallback(loadConfig(cwd))
        // The cached factory was built from the old options; without this the next turn would
        // keep using the key that was just replaced.
        forgetProvider(changed)
        setConfig(next)
        // The model state initializer runs once, so a model that no longer exists — or a first
        // model where there were none — has to be picked up explicitly.
        const ids = listModels(next).map((entry) => entry.id)
        if (ids.length > 0 && !ids.includes(activeModel.current)) selectModel(ids[0]!)
        return true
      } catch (error) {
        // Keep the config that was working. A bad write should cost the reader a message, not
        // the session they were in the middle of.
        toast(errorMessage(error), "error")
        return false
      }
    },
    [cwd, selectModel, toast],
  )

  const setupCtx = useMemo<SetupCtx>(
    () => ({ existing: Object.keys(config.provider), paired: isPaired(), discovered: discovered.models }),
    [config.provider, discovered.models],
  )

  const openSetup = useCallback(
    (presetID?: string) => {
      setPicker(null)
      setPanel(null)
      setDiscovered({ loading: false, models: [] })
      setTested(null)
      const context: SetupCtx = { existing: Object.keys(config.provider), paired: isPaired() }
      const started = beginSetup(context)
      // A preset named up front skips the first question, which is what makes the "＋ add a
      // provider" row in the picker land on something useful rather than back at the top.
      setSetup(presetID ? submitStep(started, presetID, context) : started)
    },
    [config.provider],
  )

  /**
   * The same flow, seeded for transcription. Opened by the mic rather than by a command: voice
   * needs a provider that speaks audio and a key for it, and asking for those the moment
   * someone reaches for the microphone beats an error note pointing at a config file.
   */
  const openVoiceSetup = useCallback(() => {
    setPicker(null)
    setPanel(null)
    setDiscovered({ loading: false, models: [] })
    setTested(null)
    setSetup(beginSetup({ existing: Object.keys(config.provider), paired: isPaired() }, { kind: "transcribe" }))
  }, [config.provider])

  /** The same flow, pointed the other way: a provider that can generate audio rather than read it. */
  const openSpeakSetup = useCallback(() => {
    setPicker(null)
    setPanel(null)
    setDiscovered({ loading: false, models: [] })
    setTested(null)
    setSetup(beginSetup({ existing: Object.keys(config.provider), paired: isPaired() }, { kind: "speak" }))
  }, [config.provider])

  const openPair = useCallback(() => {
    setPicker(null)
    setPanel(null)
    setSetup(null)
    const existing = readCredentials()
    const context: PairCtx = {
      existing: existing && {
        deviceId: existing.deviceId,
        workstationId: existing.workstationId,
        baseUrl: existing.baseUrl,
        name: existing.name,
      },
      knownBaseUrl: process.env.JARVIS_CLOUD_URL ?? config.cloud,
      knownEmail: gitEmail(cwd),
      defaults: { name: existing?.name ?? defaultDeviceName(), fingerprint: fingerprint(), platform: platformLabel() },
    }
    pendingCode.current = null
    const started = beginPair(context)
    setPairing(
      existing
        ? { ...started, paired: { deviceId: existing.deviceId, workstationId: existing.workstationId, name: existing.name ?? "" } }
        : started,
    )
  }, [config.cloud, cwd])

  /**
   * Drives the waiting step: ask for a code, then poll until a human approves.
   *
   * Keyed on the step and the code rather than on `pairing` itself — the countdown writes to
   * `pairing` several times a minute, and depending on the whole object would tear the poll
   * down and start a fresh request on every tick.
   */
  const pairStep = pairing?.step
  const pairCode = pairing?.code?.userCode
  useEffect(() => {
    if (pairStep !== "waiting") return
    const controller = new AbortController()

    void (async () => {
      try {
        let code: CodeResponse
        if (!pairCode) {
          const draft = pairingRef.current!.draft
          code = await requestCode(draft.baseUrl, { name: draft.name, email: draft.email || undefined })
          if (controller.signal.aborted) return
          setPairing((current) =>
            current && current.step === "waiting"
              ? {
                  ...current,
                  code: {
                    userCode: code.userCode,
                    verificationUri: code.verificationUri,
                    verificationUriComplete: code.verificationUriComplete,
                    qr: code.qr,
                  },
                  secondsLeft: code.expiresIn,
                }
              : current,
          )
        } else {
          code = pendingCode.current!
        }
        pendingCode.current = code

        const draft = pairingRef.current!.draft
        const paired = await pollForToken(draft.baseUrl, code, {
          signal: controller.signal,
          onTick: (secondsLeft) =>
            setPairing((current) => (current?.step === "waiting" ? { ...current, secondsLeft } : current)),
        })
        writeCredentials({
          baseUrl: draft.baseUrl,
          deviceId: paired.deviceId,
          token: paired.token,
          workstationId: paired.workstationId,
          name: paired.name || draft.name,
        })
        if (controller.signal.aborted) return
        setPairing((current) =>
          current ? { ...current, step: "done", paired: { ...paired } } : current,
        )
        toast(`paired as ${paired.deviceId}`)
      } catch (error) {
        if (controller.signal.aborted || error instanceof PairCancelled) return
        setPairing(null)
        turn.note(`pairing failed: ${error instanceof Error ? error.message : String(error)}`, "error")
      }
    })()

    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pairStep, pairCode])

  /**
   * Closes the pairing overlay, honouring whatever was waiting on it.
   *
   * `paired` distinguishes the two exits: finishing resumes the exact preset the reader
   * chose, while backing out still opens the provider flow, because a first run that
   * cancels pairing has no model either way and must not be left facing an empty prompt.
   */
  const closePairing = useCallback(
    (paired: boolean) => {
      setPairing(null)
      const resume = resumeSetupWith.current
      resumeSetupWith.current = null
      if (resume) openSetup(paired ? resume : undefined)
    },
    [openSetup],
  )

  const advancePair = useCallback(
    (value: string) => {
      if (!pairing) return
      if (pairing.step === "status") {
        if (value === "unpair") {
          rmSync(credentialsPath, { force: true })
          turn.note(
            `unpaired — ${credentialsPath} removed. Its token stays valid until you revoke it under Settings → Devices.`,
          )
          return closePairing(false)
        }
        return closePairing(false)
      }
      // Now paired, so `presetChoices` and the draft's key mode both resolve differently.
      if (pairing.step === "done") return closePairing(true)
      setPairing(submitPairStep(pairing, value))
    },
    [closePairing, pairing, turn],
  )

  /**
   * Looks up what the chosen provider offers, as soon as there is enough to ask with. Runs on
   * arriving at the models step rather than eagerly, so a key typed and then corrected is not
   * spent on a list request that will fail.
   *
   * The dependencies are the individual draft fields the request is built from, deliberately
   * *not* `setup` itself. Toggling a model changes `setup`, and re-running on that would abort
   * the lookup and blank the list out from under the reader mid-selection.
   */
  const onModelsStep = setup?.step === "models"
  const askWith = setup ? discoveryArgs(setup.draft) : undefined
  const askKey = JSON.stringify(askWith ?? null)
  useEffect(() => {
    if (!onModelsStep || !askWith) return
    const controller = new AbortController()
    setDiscovered({ loading: true, models: [] })
    void discoverModels(askWith, controller.signal).then(({ models, note }) => {
      if (controller.signal.aborted) return
      setDiscovered({
        loading: false,
        models: models.map((entry) => ({ value: entry.id, label: entry.label, hint: entry.hint })),
        note,
      })
    })
    return () => controller.abort()
    // askKey stands in for askWith, which is a fresh object on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onModelsStep, askKey])

  // A first run has nothing to type a prompt into usefully, so the flow is the screen. Opened
  // in an effect rather than as the initial state so the transcript note behind it is already
  // rendered when the reader cancels out.
  const autoOpened = useRef(false)
  useEffect(() => {
    if ((!initial.autoSetup && !initial.autoPair) || autoOpened.current) return
    autoOpened.current = true
    // Pairing first when both are pending: its `done` step chains into the provider flow, so
    // opening both here would put two overlays on the same zIndex.
    if (initial.autoPair) {
      resumeSetupWith.current = HOSTED_PRESET_ID
      openPair()
    }
    else openSetup()
  }, [initial.autoPair, initial.autoSetup, openPair, openSetup])

  /** Runs the round-trip when the flow reaches its check step. */
  useEffect(() => {
    if (!setup || setup.step !== "test") return
    const { entry } = draftEntry(setup.draft)
    const controller = new AbortController()
    setTested({ running: true, installing: testWillInstall(entry) })
    // The typed key travels as an argument, never through the entry: what gets written still
    // holds only the `{secret:…}` reference.
    const key = setup.draft.keyMode === "store" ? setup.draft.key : undefined
    void testProvider({ config, cwd, id: setup.draft.id, entry, key, signal: controller.signal }).then((outcome) => {
      // A genuine cancel — esc, or leaving the step — and the outcome belongs to a draft nobody
      // is looking at any more.
      if (controller.signal.aborted) return
      setTested({ running: false, outcome })
    })
    return () => controller.abort()
    // `tested` is deliberately absent, for the same reason `discovered` is absent above: this
    // effect writes it, and depending on its own write makes the cleanup abort the request it
    // started one render earlier — leaving the step spinning on a result that was thrown away.
    // `attempt` is what re-runs it.
  }, [config, cwd, setup, attempt])

  /** Writes the draft, then reloads so the new provider is usable in this session. */
  const saveSetup = useCallback(
    (draft: Draft) => {
      const { id, entry } = draftEntry(draft)
      const checked = checkEntry(entry)
      // Checked before anything is written, so a bad draft costs a message rather than a config
      // that fails to parse on the next launch.
      if (!checked.ok) return toast(`cannot save: ${checked.problems.join("; ")}`, "error")
      // An audio draft never touches the chat default, so there is no `model` to cross-check.
      const model =
        draft.kind === "chat" && listModels(config).length === 0 && draft.models[0]
          ? `${id}/${draft.models[0]}`
          : undefined
      const merged = checkMerged(config, id, checked.entry, model)
      if (!merged.ok) return toast(`cannot save: ${merged.problems.join("; ")}`, "error")

      applyWrites(planWrites(draft, { setDefaultModel: model !== undefined }), globalConfigFile())
      setSetup(null)
      setTested(null)
      if (draft.kind === "transcribe") {
        reloadConfig(id)
        return toast(`voice is ready — ${describe(keymap.voice)} to talk`, "info")
      }
      if (draft.kind === "speak") {
        reloadConfig(id)
        return toast("speech is on — /speak off to stop it", "info")
      }
      if (reloadConfig(id) && draft.models[0]) selectModel(`${id}/${draft.models[0]}`)
      toast(`${id} is ready`, "info")
    },
    [config, keymap.voice, reloadConfig, selectModel, toast],
  )

  /** One answer from the flow. Every rule about what it means lives in the reducer. */
  const advanceSetup = useCallback(
    (value: string) => {
      if (!setup) return
      /**
       * The hosted provider needs a paired device, and is now offered to unpaired ones too.
       * Picking it hands off to the pairing flow and remembers where to come back to, so the
       * answer to "I want the one with no API key" is the flow that grants it rather than a
       * refusal pointing at a shell command.
       */
      if (setup.step === "preset" && findPreset(value)?.requiresPairing && !isPaired()) {
        resumeSetupWith.current = value
        return openPair()
      }
      if (setup.step === "test") {
        if (value === "cancel") return setSetup(null)
        if (value === "retry") {
          setTested(null)
          return setAttempt((n) => n + 1)
        }
        if (value === "key") {
          setTested(null)
          return setSetup(switchKeyMode({ ...setup, step: "key" }, "store"))
        }
        return saveSetup(setup.draft)
      }
      const next = submitStep(setup, setup.step === "models" ? setup.draft.models : value, setupCtx)
      // A flow that skips the check step — voice does — has nowhere else to save from.
      if (next.step === "done") return saveSetup(next.draft)
      setSetup(next)
    },
    [openPair, saveSetup, setup, setupCtx],
  )

  /**
   * Runs a real round-trip against a configured provider and shows the outcome. Async, which is
   * why it lives here rather than in the synchronous command table: the panel opens immediately
   * with a pending message so an install does not look like a hang.
   */
  const runTest = useCallback(
    (id: string) => {
      const entry = config.provider[id]
      if (!entry) return
      setPanel(testPendingPanel(id, testWillInstall(entry)))
      void testProvider({ config, cwd, id, entry }).then((outcome) => setPanel(testPanel(id, outcome)))
    },
    [config, cwd],
  )

  const openVision = useCallback(
    (mode: VisionMode, options?: { camera?: boolean }) => {
      let credentials: Credentials | undefined
      try {
        credentials = readCredentials()
      } catch (error) {
        return turn.note(errorMessage(error), "error")
      }
      if (!credentials) return turn.note("pair first (/pair) — items are taught and found on your cloud", "error")
      setVision({ mode, credentials, camera: options?.camera })
    },
    [turn],
  )
  // `find_item` opens the screen too, unless something else owns it. An open one is left be:
  // swapping it would throw away a teach half done.
  showItems.current = (item) => {
    if (!vision && !picker && !forgetting && !panel && !setup && !pairing && blueprintView !== "full") openVision({ kind: "find", item })
  }

  const setGestures = useCallback((on?: boolean) => setGesturesOn((current) => on ?? !current), [])

  const openBlueprint = useCallback(
    (name: string) => {
      try {
        const safe = safeName(name)
        if (!exists(blueprints, safe)) writeDoc(blueprints, safe, emptyDoc(safe), "created")
        setOpened({ name: safe, after: turn.items.length })
        offered.current = true
        setBlueprintView("full")
      } catch (error) {
        turn.note(errorMessage(error), "error")
      }
    },
    [blueprints, turn],
  )

  const dispatch = useCallback(
    (name: string, args: string) => {
      const command = commands.find((entry) => entry.name === name)
      if (!command) return turn.note(`unknown command /${name} — try /help`, "error")
      runCommand(command, args, {
        turn,
        keymap,
        mcp,
        extensions,
        config,
        cwd,
        width,
        openPicker: setPicker,
        openPanel: setPanel,
        openSetup,
        openPair,
        openSpeakSetup,
        openVoiceSetup,
        reload: reloadConfig,
        testProvider: runTest,
        openVision,
        openForget: (credentials, items) => setForgetting({ credentials, items }),
        setGestures,
        openBlueprint,
        effort,
        setEffort,
        quit: () => process.exit(0),
      })
    },
    [
      commands,
      config,
      cwd,
      effort,
      extensions,
      keymap,
      mcp,
      openBlueprint,
      openPair,
      openSetup,
      openSpeakSetup,
      openVision,
      openVoiceSetup,
      reloadConfig,
      runTest,
      setGestures,
      turn,
      width,
    ],
  )

  const shell = useCallback(
    (command: string) => {
      if (!command) return
      const result = Bun.spawnSync(["bash", "-c", command], { cwd, env: { ...process.env, JARVIS: "1" } })
      const output = [result.stdout.toString(), result.stderr.toString()].filter((part) => part.trim()).join("\n")
      turn.note(`! ${command}\n${output.trimEnd() || `(exit ${result.exitCode})`}`, result.exitCode === 0 ? "info" : "error")
    },
    [cwd, turn],
  )

  const submit = useCallback(
    (text: string) => {
      history.current.push(text)
      browse.current = { index: -1, draft: "" }
      setSuggestion(null)
      vim.reset()
      // `!cmd` runs a shell command without spending a turn on it, for the constant
      // small checks — git status, a test run — that do not need the model at all.
      if (text.startsWith("!")) return shell(text.slice(1).trim())
      const parsed = parseCommandLine(text)
      // Commands and `!cmd` run now: neither needs a turn, so neither has to wait for one.
      if (parsed) return dispatch(parsed.name, parsed.args)
      if (turn.busy) {
        setQueued((current) => [...current, text])
        return turn.note(`⏎ queued: ${clip(text.split("\n")[0] ?? text, 60)}`)
      }
      turn.send(text)
    },
    [dispatch, shell, turn],
  )

  /**
   * The speaker-identification worker, started on first use and kept for the session. A ref
   * rather than state: nothing renders differently because it exists.
   */
  const speaker = useRef<Embedder | null>(null)
  // The worker holds a hundred megabytes of model. It outlives every turn and nothing else,
  // so unmounting is the one place it can be released.
  useEffect(() => () => speaker.current?.close(), [])

  /**
   * Whether this utterance is allowed through, as a refusal message or nothing.
   *
   * **Fails closed on purpose.** Every way of not knowing who spoke — no audio to check, a
   * worker that will not start, a clip too short to score — refuses. A gate that opens when
   * it is confused is not a gate, and the whole reason somebody turned this on is that the
   * agent behind it can run `bash`.
   */
  const gateVoice = useCallback(
    async (heard: Heard): Promise<string | undefined> => {
      const settings = config.voice?.speaker
      if (!settings?.enabled) return undefined
      const voices = loadVoices()
      if (voices.speakers.length === 0) return "nobody is enrolled — run `jarvis voice enrol <name>`"
      if (!heard.pcm) {
        return "cannot check whose voice that was: this recording is not raw 16 kHz audio (voice.stream is off, or the provider cannot stream)"
      }
      try {
        speaker.current ??= embedder(config)
        const { match, best } = identify(await speaker.current.embed(heard.pcm), voices, settings.threshold)
        if (match) return undefined
        // The score and the bar, both, because a threshold set too high is indistinguishable
        // from a microphone problem unless you can see the number.
        return best
          ? `that did not sound like ${best.name} (${best.score.toFixed(2)}, and the bar is ${settings.threshold})`
          : "I do not recognise that voice"
      } catch (error) {
        // A broken worker is still "I do not know who that was".
        speaker.current?.close()
        speaker.current = null
        return `could not check the voice: ${errorMessage(error)}`
      }
    },
    [config],
  )

  /**
   * Push-to-talk: first press starts recording, second press transcribes into the prompt.
   *
   * The text lands in the buffer rather than being submitted. Transcription mishears things,
   * and a misheard prompt that has already started a turn costs money to take back.
   */
  const toggleVoice = useCallback(() => {
    const active = voice.current
    if (active === "starting") return
    // Nothing configured yet: the mic asks for what it needs instead of reporting "voice is off".
    if (!active && !config.voice?.model) return openVoiceSetup()
    if (active) {
      voice.current = null
      setRecording(false)
      setHeard("")
      void active
        .stop()
        .then(async (heard) => {
          if (!heard.text) return turn.note("heard nothing")
          const refusal = await gateVoice(heard)
          if (refusal) return turn.note(refusal, "error")
          editor.current?.insert(heard.text)
        })
        .catch((error) => turn.note(errorMessage(error), "error"))
      return
    }
    // Barge-in. Reaching for the microphone means stop talking, and it has to happen on the
    // keypress rather than once the recorder is up — a second of the last answer playing into
    // the first second of the next one is exactly what makes an assistant feel deaf.
    turn.hush()
    voice.current = "starting"
    setRecording(true)
    setHeard("")

    /**
     * Streaming when the provider can, the wav-file path when it cannot.
     *
     * The fallback is chosen by asking the resolved model rather than by naming providers, so
     * `whisper-1` quietly takes the old path and `gpt-4o-transcribe` quietly takes the new one
     * with nothing to configure either way.
     */
    const start = async () => {
      if (config.voice?.stream !== false) {
        try {
          return await dictate(config, { onText: setHeard })
        } catch (error) {
          // Only a "this model cannot stream" refusal falls through. A missing key or a
          // missing recorder would fail the same way on the other path, and reporting it once
          // beats reporting it twice.
          if (!(error instanceof DictationError) || !/cannot stream/.test(error.message)) throw error
        }
      }
      return await listen(config)
    }

    void start()
      .then((session) => {
        // Stopped or cancelled while the model was still resolving: nobody is waiting for
        // this recorder, so shut it down rather than leaving the mic open.
        if (voice.current !== "starting") return void session.cancel()
        voice.current = session
      })
      .catch((error) => {
        voice.current = null
        setRecording(false)
        setHeard("")
        turn.note(errorMessage(error), "error")
      })
  }, [config, openVoiceSetup, turn])

  /**
   * The always-on wake word, when it is switched on and the models are there.
   *
   * Started once and torn down with the session. Nothing here is awaited into a render: the
   * worker takes a second to load three ONNX models, and a terminal must not wait on it.
   */
  useEffect(() => {
    const wake = config.voice?.wake
    if (!wake?.enabled) return
    const missing = missingWakeModels(wake.phrase)
    if (missing.length > 0) {
      turn.note(`wake word is on but ${missing.join(", ")} are missing — run \`jarvis wake models\``, "error")
      return
    }
    const listener = listenForWake({
      source: onnxWakeSource({ phrase: wake.phrase, recorder: config.voice?.capture }),
      settings: { threshold: wake.threshold, frames: wake.frames, refractoryMs: wake.refractoryMs },
      onWake: () => {
        wakeRef.current?.pause()
        // The earcon is the acknowledgement. Without it there is a second of silence between
        // saying the phrase and the recorder appearing, which reads as "it did not hear me"
        // and gets the phrase said again.
        play(config, "attention")
        wakeToggle.current()
      },
      onError: (message) => turn.note(`wake word: ${message}`, "error"),
    })
    wakeRef.current = listener
    return () => {
      wakeRef.current = null
      listener.close()
    }
    // Deliberately not depending on `turn`: it changes identity every turn, and restarting
    // the worker — and the microphone — on each one is not what "always on" means.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config])

  /**
   * The listener is deaf while the microphone is being recorded into, and while an answer is
   * being spoken. The first is a device conflict — on ALSA the capture device is usually
   * exclusive, so push-to-talk cannot open it while the worker holds it. The second is worse
   * than a conflict: with no echo cancellation, an assistant that says its own name out loud
   * wakes itself up, and does it again on the way out of the recording it just started.
   */
  useEffect(() => {
    const listener = wakeRef.current
    if (!listener) return
    // Recording always pauses it: on ALSA the capture device is usually exclusive, so the
    // worker holding it is why push-to-talk could not open it. Speech pauses it only when
    // barge-in is off — the whole point of barge-in is to stay listening through an answer.
    const deaf = recording || (turn.speaking && config.voice?.wake?.bargeIn === false)
    if (deaf) listener.pause()
    else listener.resume()
    // `config` is in the list only so this re-syncs after the effect above rebuilds the
    // listener: a fresh one starts unpaused, which would be wrong mid-recording.
  }, [recording, turn.speaking, config])

  wakeToggle.current = toggleVoice

  /** Drops a recording without transcribing it. Escape means stop, here as everywhere. */
  const cancelVoice = useCallback(() => {
    const active = voice.current
    if (!active) return false
    voice.current = null
    setRecording(false)
    setHeard("")
    if (active !== "starting") void active.cancel()
    return true
  }, [])

  const change = useCallback(
    (text: string) => {
      const next = suggest(text, commands, files) ?? null
      // Typing prose is the common case: keep the same reference so React can bail out
      // instead of reconciling the whole transcript on every keystroke.
      setSuggestion((current) => (current === null && next === null ? current : next))
      setSelected(0)
    },
    [commands, files],
  )

  const accept = useCallback(() => {
    const value = suggestion && completion(suggestion, selected)
    if (!suggestion || !value) return
    editor.current?.replaceToken(suggestion.token, value)
    setSuggestion(null)
  }, [selected, suggestion])

  /** Walks the prompt history, keeping the half-written draft to come back to. */
  const recall = useCallback((direction: -1 | 1) => {
    const entries = history.current
    const state = browse.current
    if (entries.length === 0) return
    if (state.index === -1) {
      if (direction === 1) return
      state.draft = editor.current?.text() ?? ""
      state.index = entries.length - 1
    } else {
      const next = state.index + direction
      if (next >= entries.length) {
        state.index = -1
        editor.current?.set(state.draft)
        return
      }
      if (next < 0) return
      state.index = next
    }
    editor.current?.set(entries[state.index]!)
  }, [])

  /** The one place an agent is switched, so the picker and the arrow keys cannot diverge. */
  const selectAgent = useCallback(
    (value: string) => {
      activeAgent.current = value
      setAgent(value)
      const chosen = resolveAgent(agents, value)
      if (chosen.model) selectModel(chosen.model)
    },
    [agents, selectModel],
  )

  /**
   * Steps through a list of names, wrapping. Shared by the agent and model cycles because the
   * only thing that differs is the list: both read a ref rather than the state they are about
   * to set, since key repeat lands several presses inside one React batch and a stale read
   * would make every press in the batch pick the same target.
   */
  const step = (names: string[], from: string, direction: -1 | 1): string | undefined => {
    if (names.length < 2) return undefined
    const index = names.indexOf(from)
    // A name from the command line need not be in the list; start from the top.
    return index === -1 ? names[0] : names[(index + direction + names.length) % names.length]
  }

  const cycleAgent = useCallback(
    (direction: -1 | 1) => {
      const next = step(Object.keys(agents), activeAgent.current, direction)
      if (next) selectAgent(next)
    },
    [agents, selectAgent],
  )

  const cycleModel = useCallback(
    (direction: -1 | 1) => {
      // The picker's order, so tab and ctrl+o agree on what "next" means.
      const next = step(
        listModels(config).map((entry) => entry.id),
        activeModel.current,
        direction,
      )
      if (next) selectModel(next)
    },
    [config, selectModel],
  )

  /**
   * Deletes a session from the picker. The live one is refused rather than deleted: the turn
   * in flight would keep appending to a file that no longer exists, and the user would have
   * no way back to the conversation on screen.
   */
  const removeSession = useCallback(
    (id: string) => {
      if (id === turn.session.id) return toast("that is the session you are in", "warn")
      toast(deleteSession(id) ? "session deleted" : "session was already gone", "info")
    },
    [toast, turn.session.id],
  )

  const pick = useCallback(
    (value: string) => {
      const kind = picker
      setPicker(null)
      switch (kind) {
        case "model":
          return selectModel(value)
        case "agent":
          return selectAgent(value)
        case "session":
          return turn.resume(value)
        case "command":
          return dispatch(value, "")
        case "theme":
          return setTheme(loadTheme(value, cwd))
        case "file":
          editor.current?.insert(value)
          return
        case "provider":
          if (value === ADD_PROVIDER) return openSetup()
          return dispatch("provider", `view ${value}`)
        case "blueprint":
          return dispatch("blueprint", value)
        case "effort":
          return dispatch("effort", value)
        default:
          return
      }
    },
    [cwd, dispatch, openSetup, picker, selectAgent, selectModel, turn],
  )

  /**
   * What a key does once the overlays, vim and the completion strip have declined it. Its own
   * function so a gesture can do exactly what the key would.
   */
  const perform = (action: Action) => {
    // Clearing the queue is the point: stop has to mean stop, not "stop this one and
    // immediately start the next thing I typed".
    if (action === "interrupt") {
      // A live recording is the nearest thing to stop, and dropping it must not also kill
      // the turn that happens to be running behind it.
      if (!cancelVoice()) {
        setQueued([])
        turn.interrupt()
      }
    } else if (action === "voice") toggleVoice()
    else if (action === "clear") turn.clear()
    else if (action === "palette") setPicker("command")
    else if (action === "tutorial") setPanel(tutorialContent(keymap, KEY_HELP, panelBody(width)))
    else if (action === "providerSetup") dispatch("provider", "")
    else if (action === "modelPicker") setPicker("model")
    else if (action === "agentPicker") setPicker("agent")
    else if (action === "sessionPicker") setPicker("session")
    else if (action === "filePicker") setPicker("file")
    else if (action === "newSession") turn.newSession()
    else if (action === "scrollUp") scroll.current?.scrollBy({ x: 0, y: -SCROLL_LINES })
    else if (action === "scrollDown") scroll.current?.scrollBy({ x: 0, y: SCROLL_LINES })
    else if (action === "scrollHalfUp") scroll.current?.scrollBy({ x: 0, y: -Math.floor(height / 2) })
    else if (action === "scrollHalfDown") scroll.current?.scrollBy({ x: 0, y: Math.floor(height / 2) })
    else if (action === "toggleReasoning") setThinking((shown) => !shown)
    // hidden → pane → full → hidden, skipping the pane on a terminal too narrow to hold
    // both it and a readable transcript.
    else if (action === "blueprintView")
      setBlueprintView((current) =>
        current === "hidden" ? (paneFits ? "pane" : "full") : current === "pane" ? "full" : "hidden",
      )
    else if (action === "scrollBottom") scroll.current?.scrollTo({ x: 0, y: scroll.current.scrollHeight })
    else if (action === "gestures") setGestures()
  }

  const gestures = useGestures({
    enabled: gesturesOn && blueprintView !== "full",
    config: {
      map: config.vision.gestures,
      minScore: config.vision.minScore,
      holdMs: config.vision.holdMs,
      cooldownMs: config.vision.cooldownMs,
    },
    onCommand: ({ label, action }) => {
      const glyph = GLYPHS[label] ?? label
      // Approval is the reason to have gestures at all: the prompt is the one place a hand
      // beats reaching for the keyboard.
      if (action === "approve" || action === "reject") {
        if (!turn.permission) return
        turn.permission.answer(action === "approve" ? "once" : "reject")
        return toast(`${glyph} ${action === "approve" ? "approved" : "rejected"}`)
      }
      // Stop and talk always work; the rest wait for whatever overlay owns the keyboard.
      if ((turn.permission || turn.question || picker || forgetting || panel || setup || pairing || vision) && action !== "interrupt" && action !== "voice") return
      perform(action as Action)
      toast(`${glyph} ${KEY_HELP.find(([name]) => name === action)?.[1] ?? action}`)
    },
  })

  useEffect(() => setCameraOverride(config.vision.camera), [config.vision.camera])
  useEffect(() => onCameraNotice((message) => toast(message)), [toast])

  // A note rather than a toast: a toast clips at one line, and this one carries the fix.
  useEffect(() => {
    if (!gestures.error) return
    turn.note(`gestures off: ${gestures.error}`, "error")
    setGesturesOn(false)
  }, [gestures.error])

  useEffect(() => {
    if (gestures.unlabelled) toast("hands arrive without gestures — the server needs hand_gesture.onnx (web/models/hand/README.md)", "warn")
  }, [gestures.unlabelled, toast])

  /** Says what the hands do the moment they start doing it. Not at launch with them off. */
  const gesturesAnnounced = useRef(false)
  useEffect(() => {
    if (!gesturesOn && !gesturesAnnounced.current) return
    gesturesAnnounced.current = true
    const map = Object.entries(config.vision.gestures).map(([label, action]) => `${GLYPHS[label] ?? label} ${action}`)
    toast(gesturesOn ? `gestures on — ${map.join(" · ")}` : "gestures off")
  }, [gesturesOn])

  // The permission prompt and the picker own the keyboard while they are open. Everything
  // else is dispatched here first — these handlers run before the focused textarea sees
  // the key, so `stopPropagation` is what keeps the completion strip from also typing.
  useKeyboard((key) => {
    const is = (action: Action) => matches(key, keymap[action])

    // Quitting outranks every overlay. An open picker or panel used to swallow ctrl+c
    // entirely, which is the same trap a running turn used to be: the moments you most want
    // out are the ones where nothing was listening.
    if (is("exit")) {
      if (quitting) process.exit(0)
      cancelVoice()
      setQueued([])
      setInterrupted(turn.interrupt())
      setQuitting(true)
      setTimeout(() => setQuitting(false), QUIT_WINDOW_MS)
      return key.stopPropagation()
    }

    // Otherwise the prompt and the overlays own the keyboard; each closes itself.
    if (turn.permission || turn.question || picker || forgetting || panel || setup || vision || blueprintView === "full") return

    // Normal-mode keys are commands, not text, so vim gets the first look. It declines
    // anything it does not map — including ctrl chords and everything in insert mode.
    if (vim.handle(key)) return key.stopPropagation()

    if (suggestion) {
      const count = suggestion.choices.length
      if (key.name === "up" || key.name === "down") {
        setSelected((index) => (index + (key.name === "up" ? count - 1 : 1)) % count)
        return key.stopPropagation()
      }
      if (is("acceptSuggestion")) {
        accept()
        return key.stopPropagation()
      }
      // Enter completes too — reaching for tab is friction when the strip is already
      // showing what you meant. An exact match is the exception: `/clear` is fully typed,
      // so Enter there means send, and swallowing it would demand a second press.
      if (is("submit")) {
        const value = completion(suggestion, selected)
        if (value && value !== suggestion.token) {
          accept()
          return key.stopPropagation()
        }
        setSuggestion(null)
      }
      if (key.name === "escape") {
        setSuggestion(null)
        return key.stopPropagation()
      }
    }

    if ((key.name === "up" || key.name === "down") && !key.ctrl && !key.meta) {
      if (editor.current?.atEdge(key.name === "up" ? "first" : "last")) {
        recall(key.name === "up" ? -1 : 1)
        return key.stopPropagation()
      }
    }

    // Left and right belong to the cursor whenever there is text to move through. An empty
    // buffer has none, so there they switch agents — the same trade up and down make with
    // history above. Not in the keymap for the same reason those are not: the binding is
    // only half a key, the other half is the state of the buffer.
    if ((key.name === "left" || key.name === "right") && !key.ctrl && !key.meta && !editor.current?.text()) {
      cycleAgent(key.name === "left" ? -1 : 1)
      return key.stopPropagation()
    }

    // Tab on an empty buffer steps the model. Forward only — shift+tab is the agent picker —
    // and safe to claim here because the completion strip already returned above when open.
    if (key.name === "tab" && !key.shift && !key.ctrl && !key.meta && !editor.current?.text()) {
      cycleModel(1)
      return key.stopPropagation()
    }

    const action = PERFORMED.find(is)
    if (action) perform(action)
  })

  const welcome = (
    <Welcome
      theme={theme}
      keymap={keymap}
      cwd={cwd}
      git={git}
      model={model}
      agent={agent}
      empty={empty}
      needsProvider={listModels(config).length === 0}
      boot={initial.boot}
    />
  )

  return (
    <box style={{ flexDirection: "column", width: "100%", height: "100%", backgroundColor: theme.bg }}>
      {/* An empty session has nothing to scroll, so it gets a plain flex box that can centre
          the wordmark. The scrollbox cannot: it is anchored to the bottom and its content box
          hugs its children, so there is no free space inside it to centre against. */}
      {/* A row only so the pane can sit beside the transcript; everything below — the
          activity line, the editor, the status bar — keeps the full width. */}
      {/* Basis 0 and clipped: the row takes what the rows below leave, never the reverse. Sized
          by its content, the pane pushed the suggestion strip and the status bar off the screen. */}
      <box style={{ flexDirection: "row", flexGrow: 1, flexBasis: 0, overflow: "hidden" }}>
      {blueprint && blueprintView === "pane" && paneFits && (
        <BlueprintPane
          root={blueprints}
          name={blueprint.name}
          revision={blueprint.revision}
          theme={theme}
          width={paneWidth}
          hint={`${describe(keymap.blueprintView)} to draw`}
        />
      )}
      {empty ? (
        <box style={{ flexGrow: 1, justifyContent: "center", alignItems: "center" }}>{welcome}</box>
      ) : (
        <scrollbox
          ref={scroll}
          stickyScroll
          stickyStart="bottom"
          style={{
            flexGrow: 1,
            rootOptions: { backgroundColor: theme.bg },
            viewportOptions: { backgroundColor: theme.bg },
            contentOptions: { backgroundColor: theme.bg, paddingLeft: 1, paddingRight: 1 },
            scrollbarOptions: { trackOptions: { foregroundColor: theme.border, backgroundColor: theme.bg } },
          }}
        >
          {welcome}
          <Messages
            items={turn.items}
            theme={theme}
            motion={motion}
            streaming={turn.busy}
            thinking={thinking}
          />
        </scrollbox>
      )}
      </box>

      {(turn.busy || turn.compacting) && (
        <Activity
          items={turn.items}
          theme={theme}
          motion={motion}
          keymap={keymap}
          compacting={turn.compacting}
          queued={queued.length}
        />
      )}

      {suggestion && !turn.permission && !turn.question && !picker && !setup && (
        <Suggestions suggestion={suggestion} selected={selected} theme={theme} />
      )}

      {turn.permission ? (
        <PermissionPrompt
          request={turn.permission.request}
          theme={theme}
          motion={motion}
          onAnswer={turn.permission.answer}
        />
      ) : (
        // The editor stays mounted under the picker so the half-written prompt behind the
        // modal is still visible, and is there again the moment the modal closes.
        <Editor
          theme={theme}
          keymap={keymap}
          motion={motion}
          busy={turn.busy}
          focused={!picker && !forgetting && !panel && !setup && !vision && !turn.question}
          handle={editor}
          onSubmit={submit}
          onChange={change}
          recording={recording}
          // Always offered: the button is the affordance, and pressing it with nothing
          // configured now opens the flow that configures it.
          onVoice={toggleVoice}
        />
      )}

      {/* Under the input rather than under the list: the keys describe what enter and tab
          will do to the buffer, so they read best next to the buffer. */}
      {suggestion && !turn.permission && !turn.question && !picker && !setup && (
        // A box, not `paddingLeft` on the text: padding on a `<text>` is ignored, and the
        // line has to start where the editor's own text does or it reads as unrelated.
        <box style={{ paddingLeft: 2 }}>
          <text fg={theme.hint}>
            {`${describe(keymap.acceptSuggestion)} or ${describe(keymap.submit)} complete · esc dismiss`}
          </text>
        </box>
      )}

      {/* The `ask` tool's question. Same picker as everything else — its answers are a list
          to choose from — but the sentence goes in the body rather than the title, which an
          over-wide title would have dropped silently, and `Other…` is offered because the
          model's options are the likely answers, not the only ones. Escape still means "stop
          asking", which the tool turns into an error telling the model to assume and say so. */}
      {turn.question && !turn.permission && (
        <Picker
          title="question"
          prompt={turn.question.question}
          allowOther
          choices={turn.question.options.map((option) => ({ value: option, label: option }))}
          theme={theme}
          motion={motion}
          onPick={turn.question.answer}
          onCancel={() => turn.question?.answer("")}
        />
      )}

      {pairing && !turn.permission && !turn.question && (
        <PairWizard
          pair={pairing}
          spec={pairStepSpec(pairing)}
          theme={theme}
          motion={motion}
          onSubmit={advancePair}
          onBack={() => setPairing(backPairStep(pairing))}
          onCancel={() => closePairing(false)}
        />
      )}

      {setup && !pairing && !turn.permission && !turn.question && (
        <Wizard
          setup={setup}
          spec={stepSpec(setup, setupCtx)}
          theme={theme}
          motion={motion}
          models={{ loading: discovered.loading, note: discovered.note }}
          result={tested ?? undefined}
          onSubmit={advanceSetup}
          onToggle={(value) => setSetup(toggleModel(setup, value))}
          onSwitchKeyMode={() => setSetup(switchKeyMode(setup, setup.draft.keyMode === "env" ? "store" : "env"))}
          onBack={() => {
            setTested(null)
            setSetup(backStep(setup))
          }}
          onCancel={() => {
            setSetup(null)
            setTested(null)
          }}
        />
      )}

      {picker && !turn.permission && !turn.question && !setup && (
        <Picker
          title={PICKER_TITLES[picker]}
          choices={choices}
          theme={theme}
          motion={motion}
          onPick={pick}
          onDelete={
            picker === "session"
              ? removeSession
              : picker === "provider"
                ? (id) => id !== ADD_PROVIDER && dispatch("provider", `delete ${id} yes`)
                : undefined
          }
          onCancel={() => setPicker(null)}
        />
      )}

      {forgetting && !picker && !turn.permission && !turn.question && !setup && (
        <Picker
          title="forget items"
          choices={forgetting.items.map((item) => ({ value: item.id, label: item.name, hint: `${item.samples} shots` }))}
          theme={theme}
          motion={motion}
          onPick={() => {}}
          onPickMany={(ids) => {
            const { credentials, items } = forgetting
            setForgetting(null)
            const names = ids.map((id) => items.find((item) => item.id === id)?.name ?? id)
            void Promise.all(ids.map((id) => deleteItem(credentials, id))).then(
              () => turn.note(`forgot ${names.join(", ")}`),
              (error: unknown) => turn.note(errorMessage(error), "error"),
            )
          }}
          onCancel={() => setForgetting(null)}
        />
      )}

      <Status
        theme={theme}
        motion={motion}
        cwd={cwd}
        git={git}
        model={effort ? `${model} · ${effort}` : model}
        agent={agent}
        usage={turn.usage}
        contextLimit={contextLimit}
        contextTokens={turn.contextTokens}
        vim={vim.mode}
        hand={
          gesturesOn
            ? gestures.stats?.state === "live"
              ? { text: `✋ ${gestures.seen ?? "…"} · ${gestures.stats.fps}fps ${gestures.stats.rttMs}ms`, live: true }
              : { text: `✋ ${gestures.stats?.state ?? "connecting"}`, live: false }
            : undefined
        }
        busy={turn.busy || turn.compacting}
        width={width}
        warn={health.warning}
        hint={
          recording
            ? // The words so far while streaming, the key to press while not. Clipped from the
              // left so the tail — what was said most recently — is the part that stays put
              // rather than scrolling away as it grows.
              heard
              ? `● ${tail(heard, Math.max(20, width - 24))}`
              : `● recording · ${describe(keymap.voice)} to transcribe`
            : copied
              ? "copied to clipboard"
              : quitting
                ? // Two things can have just happened, and conflating them reads as if the
                  // turn is still running.
                  `${interrupted ? "interrupted · " : ""}${describe(keymap.exit)} again to exit`
                : `${describe(keymap.palette)} commands`
        }
      />

      {panel && <Panel content={panel} theme={theme} motion={motion} onClose={() => setPanel(null)} />}

      {blueprint && blueprintView === "full" && !picker && !panel && !setup && !pairing && !turn.permission && !turn.question && (
        <BlueprintEditor
          root={blueprints}
          name={blueprint.name}
          theme={theme}
          gestures={config.blueprint?.pi?.gestures}
          fitTuning={config.blueprint?.pi?.fit}
          // Gestures stop while the editor is open; their camera carries on as the pen.
          handOnOpen={gesturesOn}
          onClose={() => setBlueprintView("hidden")}
        />
      )}

      {vision?.mode.kind === "calibrate" && (
        <CalibrateView
          credentials={vision.credentials}
          theme={theme}
          paused={Boolean(turn.permission || turn.question)}
          onClose={() => setVision(null)}
        />
      )}

      {vision && vision.mode.kind !== "calibrate" && (
        <VisionView
          credentials={vision.credentials}
          initial={vision.mode}
          camera={vision.camera}
          threshold={config.vision.threshold}
          theme={theme}
          motion={motion}
          // Hidden, not closed, while a prompt is up: closing would drop the shots taken so far.
          paused={Boolean(turn.permission || turn.question)}
          onClose={() => setVision(null)}
          onTaught={(name, samples) => toast(`taught ${name} from ${samples} shots — looking for it now`)}
        />
      )}

      <Toasts toasts={toasts} theme={theme} motion={motion} />
    </box>
  )
}
