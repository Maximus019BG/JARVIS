"use client";

import axios from "axios";
import { Box, Download, Loader2 } from "lucide-react";
import { useMemo, useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { Checkbox } from "~/components/ui/checkbox";
import { Textarea } from "~/components/ui/textarea";
import { problem } from "~/lib/api/error";
import { buildModel, type Model3d } from "~/lib/model3d";
import { useWorkstationBlueprints } from "~/lib/workstation-blueprints";
import { useActiveWorkstation } from "~/lib/workstation-hooks";
import { downloadStl, Model3dViewer } from "./model3d-viewer";

/** Same list as `VIEWS` in server/blueprint-model3d.ts; that file is server-only. */
const VIEW_LABELS = ["front", "side", "top", "section", "detail", "unknown"] as const;
type ViewLabel = (typeof VIEW_LABELS)[number];
const MAX_VIEWS = 6;

/**
 * Pick blueprints, say which view each one shows, and let the agent build a 3D model from them.
 * More views → fewer guesses; one view still gives a model, with its guesses marked.
 */
export function Model3dBuilder() {
  const { data: workstation } = useActiveWorkstation();
  const blueprints = useWorkstationBlueprints(workstation?.id);
  const [chosen, setChosen] = useState<Record<string, ViewLabel>>({});
  const [notes, setNotes] = useState("");
  const [model, setModel] = useState<Model3d | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const built = useMemo(() => (model ? buildModel(model) : null), [model]);
  const picked = Object.keys(chosen);

  const toggle = (id: string, on: boolean) =>
    setChosen(({ [id]: _drop, ...rest }) => (on && Object.keys(rest).length < MAX_VIEWS ? { ...rest, [id]: "unknown" } : rest));

  const build = async () => {
    setBusy(true);
    setError(null);
    try {
      const { data } = await axios.post<{ model: Model3d }>("/api/blueprint/model3d", {
        views: picked.map((blueprintId) => ({ blueprintId, view: chosen[blueprintId] })),
        notes,
      });
      setModel(data.model);
    } catch (caught) {
      setError(problem(caught, "The agent could not build a model."));
    } finally {
      setBusy(false);
    }
  };

  const name = picked.map((id) => blueprints.find((entry) => entry.id === id)?.name).filter(Boolean).join("-");

  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,340px)_minmax(0,1fr)]">
      <Card>
        <CardHeader>
          <CardTitle>Blueprints</CardTitle>
          <CardDescription>
            Pick up to {MAX_VIEWS} drawings of the same object and say which view each shows. More views, fewer guesses.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {!workstation ? (
            <p className="text-muted-foreground text-sm">Select a workstation first.</p>
          ) : blueprints.length === 0 ? (
            <p className="text-muted-foreground text-sm">No blueprints in this workstation yet.</p>
          ) : (
            <ul className="space-y-2">
              {blueprints.map((entry) => {
                const view = chosen[entry.id];
                return (
                  <li key={entry.id} className="flex items-center gap-2">
                    <Checkbox
                      id={`bp-${entry.id}`}
                      checked={view !== undefined}
                      onCheckedChange={(on) => toggle(entry.id, on === true)}
                    />
                    <label htmlFor={`bp-${entry.id}`} className="min-w-0 flex-1 truncate text-sm">
                      {entry.name}
                    </label>
                    {view && (
                      <select
                        aria-label={`Which view ${entry.name} shows`}
                        className="border-input bg-background rounded-md border px-2 py-1 text-xs"
                        value={view}
                        onChange={(event) => setChosen({ ...chosen, [entry.id]: event.target.value as ViewLabel })}
                      >
                        {VIEW_LABELS.map((label) => (
                          <option key={label} value={label}>
                            {label}
                          </option>
                        ))}
                      </select>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <Textarea
            placeholder="Anything the drawings don't say — e.g. answers to the agent's questions: 'the circle is a through hole, 8 mm'"
            value={notes}
            maxLength={4000}
            onChange={(event) => setNotes(event.target.value)}
          />
          <Button className="w-full" disabled={busy || picked.length === 0} onClick={() => void build()}>
            {busy ? <Loader2 className="mr-2 size-4 animate-spin" /> : <Box className="mr-2 size-4" />}
            {model ? "Rebuild" : "Build 3D model"}
          </Button>
          {error && <p className="text-destructive text-sm">{error}</p>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-start justify-between gap-2">
          <div>
            <CardTitle>3D model</CardTitle>
            <CardDescription>{model ? model.summary : "Built by a free model from the blueprints you pick."}</CardDescription>
          </div>
          {built?.solid && (
            <Button variant="outline" size="sm" onClick={() => downloadStl(built, name)}>
              <Download className="mr-2 size-4" />
              STL
            </Button>
          )}
        </CardHeader>
        <CardContent className="space-y-4">
          {built?.solid ? (
            <Model3dViewer built={built} />
          ) : (
            <div className="text-muted-foreground flex h-[420px] items-center justify-center text-sm">
              {busy ? "Reading the drawings…" : "Nothing built yet."}
            </div>
          )}
          {built && built.errors.length > 0 && (
            <p className="text-destructive text-sm">Skipped: {built.errors.join("; ")}</p>
          )}
          {model && model.questions.length > 0 && (
            <div className="space-y-1">
              <p className="text-sm font-medium">The agent asks</p>
              <ul className="text-muted-foreground list-disc pl-5 text-sm">
                {model.questions.map((question) => (
                  <li key={question}>{question}</li>
                ))}
              </ul>
              <p className="text-muted-foreground text-xs">Answer in the notes box and rebuild.</p>
            </div>
          )}
          {model && (
            <ol className="space-y-1 text-sm">
              {model.features.map((feature, index) => (
                <li key={index} className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs">{index + 1}.</span>
                  <span>{feature.op === "revolve" ? "revolve" : `${feature.op} · ${feature.plane}`}</span>
                  <Badge variant={feature.source === "guess" ? "outline" : "secondary"}>
                    {feature.source === "guess" ? "guessed" : "from drawing"}
                  </Badge>
                  {feature.note && <span className="text-muted-foreground text-xs">{feature.note}</span>}
                </li>
              ))}
            </ol>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
