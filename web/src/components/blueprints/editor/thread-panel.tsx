"use client";

import { parseThread, THREAD_SIZES, type ThreadStyle } from "@blueprint/thread.ts";
import React from "react";

import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";

const KINDS = [
  { kind: "internal", label: "Threaded hole" },
  { kind: "external", label: "Threaded rod" },
] as const;

/** What the thread tool draws next. Same fields as the agent's `blueprint_thread`. */
export function ThreadPanel({
  value,
  units,
  onChange,
}: {
  value: ThreadStyle;
  units: string;
  onChange: (next: ThreadStyle) => void;
}) {
  const valid = parseThread(value.size) !== undefined;
  const through = value.kind === "internal" && value.through === true;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-1" role="group" aria-label="Kind of thread">
        {KINDS.map((entry) => (
          <Button
            key={entry.kind}
            type="button"
            size="sm"
            variant={value.kind === entry.kind ? "default" : "outline"}
            aria-pressed={value.kind === entry.kind}
            onClick={() => onChange({ ...value, kind: entry.kind })}
          >
            {entry.label}
          </Button>
        ))}
      </div>

      <div className="space-y-1">
        <Label htmlFor="thread-size" className="text-xs">
          Size
        </Label>
        <Input
          id="thread-size"
          list="thread-sizes"
          value={value.size}
          onChange={(event) => onChange({ ...value, size: event.target.value })}
          aria-invalid={!valid}
          aria-describedby="thread-size-help"
          className="h-8"
        />
        <datalist id="thread-sizes">
          {THREAD_SIZES.map((size) => (
            <option key={size} value={size} />
          ))}
        </datalist>
        <p id="thread-size-help" className={valid ? "text-muted-foreground text-xs" : "text-destructive text-xs"}>
          {valid ? "M6 is 6 mm across. M6x0.75 sets a finer pitch." : "Use a size like M6, or M6x0.75 with a pitch."}
        </p>
      </div>

      {value.kind === "internal" && (
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={through}
            onCheckedChange={(checked) => onChange({ ...value, through: checked === true })}
          />
          Goes all the way through
        </label>
      )}

      {!through && (
        <div className="space-y-1">
          <Label htmlFor="thread-depth" className="text-xs">
            {value.kind === "internal" ? "Depth" : "Length"} for the front view ({units})
          </Label>
          <Input
            id="thread-depth"
            type="number"
            min={0}
            step="any"
            placeholder="Not shown"
            value={value.depth ?? ""}
            onChange={(event) => {
              const depth = Number(event.target.value);
              onChange({ ...value, depth: depth > 0 ? depth : undefined });
            }}
            className="h-8"
          />
        </div>
      )}

      <p className="text-muted-foreground text-xs">
        Click on the drawing for the view from the front. Drag for the view from the side
        {value.kind === "internal" ? ", with the material cut open so the hole shows." : "."}
      </p>
    </div>
  );
}
