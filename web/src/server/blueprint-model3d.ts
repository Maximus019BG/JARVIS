import type { BlueprintDoc, Entity } from "@blueprint/schema.ts";
import { buildModel, Model3dSchema, type Model3d } from "~/lib/model3d";
import { keyFor } from "~/server/gateway/keys";
import { callUpstream } from "~/server/gateway/proxy";
import { resolveChain } from "~/server/gateway/resolve";

/** The free model (Groq free tier). Change the alias in `upstreams.ts`, not here. */
export const MODEL3D_MODEL = "jarvis-free";

export const VIEWS = ["front", "side", "top", "section", "detail", "unknown"] as const;
export type ViewLabel = (typeof VIEWS)[number];
export type LabelledView = { name: string; view: ViewLabel; doc: BlueprintDoc };

const round = (n: number) => Math.round(n * 100) / 100;

const DROPPED = new Set(["id", "layer", "stroke", "width", "dash"]);

/** An entity as the model needs it: geometry and meaning, no ids or colours. Dashed = hidden edge. */
function compact(entity: Entity): Record<string, unknown> {
  const json = JSON.parse(
    JSON.stringify(entity, (key, value: unknown) =>
      DROPPED.has(key) ? undefined : typeof value === "number" ? round(value) : value,
    ),
  ) as Record<string, unknown>;
  return entity.dash && entity.dash !== "solid" ? { ...json, hidden: true } : json;
}

/** One message per view, so the model can tell which drawing a number came from. */
export function describeViews(views: LabelledView[]): string {
  return views
    .map(({ name, view, doc }) =>
      [
        `## Blueprint "${name}" — view: ${view}`,
        `units: ${doc.units}; viewBox [minX, minY, width, height]: ${JSON.stringify(doc.viewBox.map(round))}`,
        `entities (${doc.entities.length}):`,
        ...doc.entities.slice(0, 400).map((entity) => JSON.stringify(compact(entity))),
        ...(doc.entities.length > 400 ? [`… ${doc.entities.length - 400} more left out`] : []),
      ].join("\n"),
    )
    .join("\n\n");
}

export const SYSTEM_PROMPT = `You turn 2D engineering blueprints into a 3D model made of CAD steps.

Blueprint coordinates: x to the right, y DOWN (SVG). A dimension entity's "label" (or its length a→b) is a measured size. "hidden": true marks a dashed line (a hidden edge). Text entities are notes.

World axes: X right, Y back, Z up. Each sketch is 2D in its plane with v pointing UP (flip blueprint y: v = -y):
- plane "top":   u→X, v→Y, extruded up along +Z starting at "offset"
- plane "front": u→X, v→Z, extruded backwards along +Y starting at "offset"
- plane "side":  u→Y, v→Z, extruded along +X starting at "offset" (right-hand side view)
Place the object so it sits on Z=0 and is roughly centred on X=0, Y=0.

Steps ("features"):
- {"op":"extrude"|"cut","plane":"top"|"front"|"side","profile":P,"offset":number,"depth":number>0,"source":"drawing"|"guess","note":"why"}
- {"op":"revolve","center":[x,y],"points":[[r,z],...] (r>=0, right half of the section through a vertical axis),"source":...,"note":...}
P is {"shape":"rect","center":[u,v],"w":n,"h":n} | {"shape":"circle","center":[u,v],"r":n} | {"shape":"polygon","points":[[u,v],...]}.
All extrudes and revolves are unioned, then every cut is subtracted. Make cuts a little longer than the material so they go through cleanly.

Rules:
- Sizes written on a drawing are exact. Use them. Proportions read off the drawing fill the gaps.
- With one view, still build a plausible solid: extrude the outline (guess a depth from proportions, or revolve it if it is clearly round), and mark every assumption "source":"guess" with a short note.
- With several views, match features across them (the same width in front and top, a circle in top that is a pair of hidden lines in front = a hole). Say in a note when views disagree.
- Ask at most 3 "questions", only where the answer would change the shape a lot (hole or boss? how deep?). Still build your best guess.

Answer with ONE JSON object and nothing else:
{"summary":"one or two sentences: what the object is and how sure you are","features":[...],"questions":["..."]}`;

export type AgentResult =
  | { ok: true; model: Model3d; upstream: string; attempts: number }
  | { ok: false; status: number; error: string; detail?: string };

type Message = { role: "system" | "user" | "assistant"; content: string };

/**
 * Checks one reply: JSON, the schema, and that every step builds. Each failure is worded as an
 * instruction, because it goes straight back to the model as the retry prompt. A reply that
 * builds but skips some steps is still a model (`problem` set): better than nothing on the last try.
 */
export function checkReply(content: string): { model?: Model3d; problem?: string } {
  let json: unknown;
  try {
    json = JSON.parse(content.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    return { problem: "That was not valid JSON. Answer with the JSON object only." };
  }
  const parsed = Model3dSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 8).map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    return { problem: `The JSON does not match the format:\n${issues.join("\n")}\nFix these and send the whole object again.` };
  }
  const built = buildModel(parsed.data);
  if (!built.solid) {
    return { problem: `Nothing solid could be built${built.errors.length ? `: ${built.errors.join("; ")}` : ""}. Add at least one extrude or revolve.` };
  }
  if (built.errors.length > 0) {
    return {
      model: parsed.data,
      problem: `These steps could not be built and were skipped: ${built.errors.join("; ")}. Fix or drop them (a line on a drawing is an edge, not a shape) and send the whole object again.`,
    };
  }
  return { model: parsed.data };
}

/**
 * One model call through the gateway's routing table, falling through upstreams the way the
 * device gateway does, minus metering.
 * ponytail: unmetered — fine while it only runs on a free model; meter it before pointing it at a paid one.
 */
async function complete(messages: Message[], signal: AbortSignal): Promise<{ content: string; upstream: string } | { status: number; error: string; detail?: string }> {
  const targets = resolveChain(MODEL3D_MODEL).filter((target) => keyFor(target.upstream.keyName));
  if (targets.length === 0) {
    return {
      status: 503,
      error: "model_unavailable",
      detail: "No free model is set up. Set GATEWAY_KEY_D (a Groq key, free tier) on the server.",
    };
  }
  let last: { status: number; error: string; detail?: string } = { status: 502, error: "upstream_error" };
  for (const target of targets) {
    const attempt = await callUpstream(
      target,
      keyFor(target.upstream.keyName)!,
      { model: target.model, messages, temperature: 0.2, max_tokens: 6000, response_format: { type: "json_object" } },
      signal,
    );
    if (!attempt.ok) {
      last = { status: attempt.failure.status, error: attempt.failure.code, detail: attempt.failure.message };
      continue;
    }
    const body = (await attempt.response.json()) as { choices?: { message?: { content?: string } }[] };
    return { content: body.choices?.[0]?.message?.content ?? "", upstream: target.upstream.name };
  }
  return last;
}

/** Blueprints in, checked model out. `notes` carries the user's answers to earlier questions. */
export async function buildFromBlueprints(views: LabelledView[], notes: string, signal: AbortSignal): Promise<AgentResult> {
  const messages: Message[] = [
    { role: "system", content: SYSTEM_PROMPT },
    {
      role: "user",
      content: [describeViews(views), notes.trim() ? `## The user says\n${notes.trim()}` : ""].filter(Boolean).join("\n\n"),
    },
  ];
  const MAX_TRIES = 2;
  for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
    const reply = await complete(messages, signal);
    if (!("content" in reply)) return { ok: false, ...reply };
    const checked = checkReply(reply.content);
    const done = checked.model && (!checked.problem || attempt === MAX_TRIES);
    if (done) return { ok: true, model: checked.model!, upstream: reply.upstream, attempts: attempt };
    if (attempt === MAX_TRIES) return { ok: false, status: 502, error: "bad_model_reply", detail: checked.problem };
    messages.push({ role: "assistant", content: reply.content }, { role: "user", content: checked.problem! });
  }
  return { ok: false, status: 502, error: "bad_model_reply" };
}
