import { NextResponse } from "next/server";
import { z } from "zod";

import { auth } from "~/lib/auth";
import { docFromMetadata } from "~/server/blueprint-legacy";
import { buildFromBlueprints, VIEWS, type LabelledView } from "~/server/blueprint-model3d";
import { ownsBlueprint } from "~/server/ownership";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Two model calls at most, each under the upstream's 120 s timeout. */
export const maxDuration = 300;

const bodySchema = z.object({
  views: z
    .array(z.object({ blueprintId: z.string().min(1).max(100), view: z.enum(VIEWS) }))
    .min(1)
    .max(6),
  /** Answers to the agent's questions, or anything else it should know. */
  notes: z.string().max(4000).default(""),
});

/**
 * Builds a 3D model (a checked list of CAD steps) from 1–6 of the user's blueprints, each
 * labelled with the view it shows. The browser turns the steps into a solid.
 */
export async function POST(request: Request) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let body: z.infer<typeof bodySchema>;
  try {
    body = bodySchema.parse(await request.json());
  } catch {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  // One joined query per blueprint, all at once.
  const rows = await Promise.all(body.views.map((entry) => ownsBlueprint(session.user.id, entry.blueprintId)));
  const views: LabelledView[] = [];
  for (const [index, row] of rows.entries()) {
    if (row === "not_found") return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (row === "forbidden") return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    const { doc } = docFromMetadata(row.metadata, row.name);
    if (!doc) return NextResponse.json({ error: "empty_blueprint", detail: `${row.name} has nothing drawn` }, { status: 422 });
    views.push({ name: row.name, view: body.views[index]!.view, doc });
  }

  const result = await buildFromBlueprints(views, body.notes, request.signal);
  if (!result.ok) return NextResponse.json({ error: result.error, detail: result.detail }, { status: result.status });
  return NextResponse.json({ model: result.model, upstream: result.upstream, attempts: result.attempts });
}
