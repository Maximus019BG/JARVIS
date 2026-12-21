import { booleans, extrusions, geometries, measurements, primitives, transforms } from "@jscad/modeling";
import { z } from "zod";

/**
 * A 3D model as a short list of CAD steps, not a mesh: the agent writes steps it can reason
 * about and change ("this hole is 8 mm, not 6"), and the browser turns them into a solid.
 *
 * World axes: X right, Y back (away from the viewer), Z up. Units are the blueprints' (mm).
 * Every sketch is 2D in its own plane with `v` pointing up, the way you would read the view:
 * - `top`:   u → X, v → Y, extruded up along +Z from `offset`
 * - `front`: u → X, v → Z, extruded backwards along +Y from `offset`
 * - `side`:  u → Y, v → Z, extruded along +X from `offset` (the right-hand side view)
 * `revolve` turns an (r, z) outline around a vertical axis standing at `center` on the ground.
 */
const pt = z.tuple([z.number(), z.number()]);

export const ProfileSchema = z.discriminatedUnion("shape", [
  z.object({ shape: z.literal("rect"), center: pt, w: z.number().positive(), h: z.number().positive() }),
  z.object({ shape: z.literal("circle"), center: pt, r: z.number().positive() }),
  z.object({ shape: z.literal("polygon"), points: z.array(pt).min(3).max(200) }),
]);

/** Where a step came from. Guessed steps are drawn translucent, so a guess never passes for a measurement. */
const source = z.enum(["drawing", "guess"]);

export const FeatureSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.enum(["extrude", "cut"]),
    plane: z.enum(["top", "front", "side"]),
    profile: ProfileSchema,
    offset: z.number().default(0),
    depth: z.number().positive(),
    source,
    note: z.string().max(300).optional(),
  }),
  z.object({
    op: z.literal("revolve"),
    center: pt.default([0, 0]),
    /** (r, z) with r ≥ 0: the right half of the section through the axis. */
    points: z.array(pt).min(3).max(200),
    source,
    note: z.string().max(300).optional(),
  }),
]);

export const Model3dSchema = z.object({
  summary: z.string().max(1000),
  features: z.array(FeatureSchema).min(1).max(60),
  /** What would change the shape most if answered. Asked instead of guessed when it matters. */
  questions: z.array(z.string().max(300)).max(5).default([]),
});

export type Feature = z.infer<typeof FeatureSchema>;
export type Model3d = z.infer<typeof Model3dSchema>;
type Geom3 = geometries.geom3.Geom3;

const QUARTER = Math.PI / 2;

function profile2d(profile: z.infer<typeof ProfileSchema>) {
  switch (profile.shape) {
    case "rect":
      return primitives.rectangle({ center: profile.center, size: [profile.w, profile.h] });
    case "circle":
      return primitives.circle({ center: profile.center, radius: profile.r, segments: 48 });
    case "polygon":
      return primitives.polygon({ points: counterClockwise(profile.points) });
  }
}

/** JSCAD wants counter-clockwise outlines; a model writes whichever way round it likes. */
function counterClockwise(points: [number, number][]): [number, number][] {
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const [x1, y1] = points[i]!;
    const [x2, y2] = points[(i + 1) % points.length]!;
    area += x1 * y2 - x2 * y1;
  }
  return area < 0 ? [...points].reverse() : points;
}

function cross(o: [number, number], a: [number, number], b: [number, number]) {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function segmentsCross(p1: [number, number], p2: [number, number], q1: [number, number], q2: [number, number]) {
  const d1 = cross(q1, q2, p1);
  const d2 = cross(q1, q2, p2);
  const d3 = cross(p1, p2, q1);
  const d4 = cross(p1, p2, q2);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/**
 * Why an outline cannot be a solid, or null. A zig-zag *line* sent as a polygon has no area,
 * and a figure-eight crosses itself; JSCAD builds either without complaint and the booleans
 * then quietly wreck the whole model, so both are refused here instead.
 * ponytail: O(n²) edge check; fine at the schema's 200-point cap.
 */
export function outlineProblem(points: [number, number][]): string | null {
  let area = 0;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const [x1, y1] = points[i]!;
    const [x2, y2] = points[(i + 1) % points.length]!;
    area += x1 * y2 - x2 * y1;
    minX = Math.min(minX, x1); maxX = Math.max(maxX, x1); minY = Math.min(minY, y1); maxY = Math.max(maxY, y1);
  }
  if (Math.abs(area / 2) < 1e-3 * Math.max(1, (maxX - minX) * (maxY - minY))) return "the outline has no area (an open line is not a shape)";
  const n = points.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // neighbours through the closing edge
      if (segmentsCross(points[i]!, points[(i + 1) % n]!, points[j]!, points[(j + 1) % n]!)) return "the outline crosses itself";
    }
  }
  return null;
}

/** One extrude, cut or revolve as a solid in world coordinates. */
export function featureSolid(feature: Feature): Geom3 {
  const outline = feature.op === "revolve" ? feature.points : feature.profile.shape === "polygon" ? feature.profile.points : null;
  const problem = outline && outlineProblem(outline);
  if (problem) throw new Error(problem);
  if (feature.op === "revolve") {
    // extrudeRotate reads the XY outline as (radius, height) and already stands the result up
    // along Z; it only needs walking to `center`.
    const outline = primitives.polygon({
      points: counterClockwise(feature.points.map(([r, h]) => [Math.max(0, r), h])),
    });
    const solid = extrusions.extrudeRotate({ segments: 48 }, outline);
    return transforms.translate([feature.center[0], feature.center[1], 0], solid);
  }
  const { plane } = feature;
  // A cut that ends exactly on a face leaves a paper-thin skin over the hole; models write
  // "offset 0, depth = thickness" all the time, so every cut reaches a little past both faces.
  const reach = feature.op === "cut" ? Math.max(0.01, feature.depth * 0.01) : 0;
  const offset = feature.offset - reach;
  const depth = feature.depth + 2 * reach;
  const slab = extrusions.extrudeLinear({ height: depth }, profile2d(feature.profile));
  if (plane === "top") return transforms.translateZ(offset, slab);
  if (plane === "front") {
    // rotateX(90°) maps (u, v, n) → (u, −n, v); starting the slab at −(offset + depth) lands it on
    // Y ∈ [offset, offset + depth] without a mirror, which would turn the solid inside out.
    return transforms.rotateX(QUARTER, transforms.translateZ(-(offset + depth), slab));
  }
  // (u, v, n) → (n, u, v): rotateX(90°) then rotateZ(90°).
  return transforms.rotateZ(QUARTER, transforms.rotateX(QUARTER, transforms.translateZ(offset, slab)));
}

export type BuiltModel = {
  /** Everything added, minus everything cut. Null when nothing could be built. */
  solid: Geom3 | null;
  /** Each guessed step on its own, drawn over the solid so guesses stay visible. */
  guessed: Geom3[];
  /** Steps that failed to build, by index, so one bad step does not lose the whole model. */
  errors: string[];
};

/**
 * Additions are unioned, then every cut is subtracted — order-free, so the agent never has to
 * think about sequence.
 * ponytail: no ordered history (cut, then add back inside the hole); add a sequence if models need it.
 */
export function buildModel(model: Pick<Model3d, "features">): BuiltModel {
  const added: Geom3[] = [];
  const cuts: Geom3[] = [];
  const guessed: Geom3[] = [];
  const errors: string[] = [];
  model.features.forEach((feature, index) => {
    try {
      const solid = featureSolid(feature);
      (feature.op === "cut" ? cuts : added).push(solid);
      if (feature.source === "guess") guessed.push(solid);
    } catch (error) {
      errors.push(`step ${index + 1} (${feature.op}): ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  if (added.length === 0) return { solid: null, guessed, errors };
  const body = added.length === 1 ? added[0]! : booleans.union(added);
  const solid = cuts.length > 0 ? booleans.subtract(body, cuts) : body;
  return { solid, guessed, errors };
}

/** Triangles as a flat xyz array, ready for a three.js BufferGeometry. */
export function triangles(solid: Geom3): Float32Array {
  const out: number[] = [];
  for (const polygon of geometries.geom3.toPolygons(solid)) {
    const v = polygon.vertices;
    for (let i = 1; i + 1 < v.length; i++) out.push(...v[0]!, ...v[i]!, ...v[i + 1]!);
  }
  return new Float32Array(out);
}

/** [[minX, minY, minZ], [maxX, maxY, maxZ]], for framing the camera and for tests. */
export function bounds(solid: Geom3) {
  return measurements.measureBoundingBox(solid);
}
