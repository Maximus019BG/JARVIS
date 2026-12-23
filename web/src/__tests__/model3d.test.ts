import { measurements } from "@jscad/modeling";
import { bounds, buildModel, Model3dSchema, outlineProblem, triangles, type Feature } from "~/lib/model3d";
import { checkReply, describeViews } from "~/server/blueprint-model3d";

const box = (plane: "top" | "front" | "side", depth: number, extra: Partial<Feature> = {}): Feature =>
  ({ op: "extrude", plane, profile: { shape: "rect", center: [0, 0], w: 40, h: 20 }, offset: 0, depth, source: "drawing", ...extra }) as Feature;

const rounded = (box: number[][]) => box.map((p) => p.map((n) => Math.round(n * 1000) / 1000));

describe("model3d", () => {
  test("each sketch plane lands on the axes the prompt promises", () => {
    // top: u→X, v→Y, up +Z
    expect(rounded(bounds(buildModel({ features: [box("top", 5)] }).solid!))).toEqual([[-20, -10, 0], [20, 10, 5]]);
    // front: u→X, v→Z, back +Y
    expect(rounded(bounds(buildModel({ features: [box("front", 5)] }).solid!))).toEqual([[-20, 0, -10], [20, 5, 10]]);
    // side: u→Y, v→Z, along +X
    expect(rounded(bounds(buildModel({ features: [box("side", 5, { offset: 3 })] }).solid!))).toEqual([
      [3, -20, -10],
      [8, 20, 10],
    ]);
  });

  test("a cut removes volume, and guessed steps are kept apart", () => {
    const plate = box("top", 10);
    const hole: Feature = {
      op: "cut",
      plane: "top",
      profile: { shape: "circle", center: [0, 0], r: 5 },
      offset: -1,
      depth: 12,
      source: "guess",
    };
    const built = buildModel({ features: [plate, hole] });
    const volume = measurements.measureVolume(built.solid!);
    expect(volume).toBeLessThan(40 * 20 * 10);
    expect(volume).toBeGreaterThan(40 * 20 * 10 - Math.PI * 25 * 10 - 50);
    expect(built.guessed).toHaveLength(1);
    expect(triangles(built.solid!).length % 9).toBe(0);
  });

  test("revolve stands on the ground around its axis, wound either way", () => {
    const cup = buildModel({
      features: [{ op: "revolve", center: [10, 0], points: [[0, 0], [0, 30], [15, 30], [15, 0]].reverse() as [number, number][], source: "drawing" }],
    });
    expect(rounded(bounds(cup.solid!))).toEqual([[-5, -15, 0], [25, 15, 30]]);
  });

  test("the schema refuses what the builder cannot use", () => {
    expect(Model3dSchema.safeParse({ summary: "", features: [] }).success).toBe(false);
    expect(Model3dSchema.safeParse({ summary: "x", features: [box("top", 0)] }).success).toBe(false);
    const ok = Model3dSchema.parse({ summary: "x", features: [{ ...box("top", 2), offset: undefined }] });
    expect(ok.questions).toEqual([]);
    expect((ok.features[0] as { offset: number }).offset).toBe(0);
  });
});

describe("model3d agent checks", () => {

  test("a good reply passes, even fenced; junk and unbuildable replies come back as instructions", () => {
    const good = JSON.stringify({ summary: "a plate", features: [box("top", 4)] });
    for (const reply of [checkReply(good), checkReply("```json\n" + good + "\n```")]) {
      expect(reply.model?.summary).toBe("a plate");
      expect(reply.problem).toBeUndefined();
    }
    expect(checkReply("sure! here it is").problem).toContain("not valid JSON");
    expect(checkReply(JSON.stringify({ summary: "x", features: [{ op: "extrude" }] })).problem).toContain("does not match");
    const onlyCuts = JSON.stringify({ summary: "x", features: [{ ...box("top", 4), op: "cut" }] });
    expect(checkReply(onlyCuts).problem).toContain("Nothing solid");
  });

  test("a zig-zag line sent as a cut is skipped and explained, the rest still builds", () => {
    const zigzag = { ...box("top", 4), op: "cut", profile: { shape: "polygon", points: [[0, 0], [1, 2], [2, -2], [3, 2], [4, 0]] } };
    const reply = checkReply(JSON.stringify({ summary: "x", features: [box("top", 4), zigzag] }));
    expect(reply.model).toBeDefined();
    expect(reply.problem).toContain("step 2 (cut)");
  });

  test("views are described without ids or colours, and dashed lines say they are hidden", () => {
    const text = describeViews([
      {
        name: "plate",
        view: "front",
        doc: {
          schema: 1,
          id: "bp",
          name: "plate",
          units: "mm",
          viewBox: [0, 0, 100, 50],
          layers: [{ name: "outline" } as never],
          entities: [
            { id: "e1", layer: "outline", stroke: "#fff", type: "rect", at: [10, 10], w: 40.123, h: 20 },
            { id: "e2", type: "line", a: [0, 0], b: [5, 5], dash: "dashed" },
          ],
          parts: [],
          nets: [],
        },
      },
    ]);
    expect(text).toContain('view: front');
    expect(text).toContain('"w":40.12');
    expect(text).toContain('"hidden":true');
    expect(text).not.toContain("e1");
    expect(text).not.toContain("#fff");
  });
});

describe("outlineProblem", () => {
  test("a square is fine; a flat zig-zag and a figure-eight are not", () => {
    expect(outlineProblem([[0, 0], [10, 0], [10, 10], [0, 10]])).toBeNull();
    expect(outlineProblem([[0, 0], [5, 0], [10, 0]])).toContain("no area");
    expect(outlineProblem([[0, 0], [10, 10], [10, 0], [0, 4]])).toContain("crosses itself");
    // The real failure: a zig-zag around a baseline, closed straight back across itself.
    expect(outlineProblem([[114.3, 99.06], [115.75, 97.16], [117.2, 100.96], [118.65, 97.16], [124.46, 99.06]])).toContain("crosses itself");
  });
});
