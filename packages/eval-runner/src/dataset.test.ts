import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createExecutionPlan,
  loadDataset,
  resolveReferenceFixturePath,
} from "./dataset.js";
import { EvalDatasetError } from "./schema.js";
import {
  makeCase,
  makePng,
  makeTempDir,
  removeDir,
  writeTestDataset,
} from "./test/helpers.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = makeTempDir();
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) removeDir(tempDirs.pop()!);
});

describe("loadDataset", () => {
  it("loads cases sorted by filename and resolves fixtures inside the dataset root", () => {
    const root = tempDir();
    mkdirSync(join(root, "fixtures"), { recursive: true });
    writeFileSync(join(root, "fixtures", "ref.png"), makePng(64, 64));
    writeTestDataset(root, [
      makeCase("b-case"),
      makeCase("a-case", {
        referenceImage: "fixtures/ref.png",
        title: undefined,
      }),
    ]);

    const dataset = loadDataset(join(root, "dataset.json"));
    expect(dataset.rootDir).toBe(root);
    expect(dataset.manifest.name).toBe("test-dataset");
    expect(dataset.cases.map((item) => item.id)).toEqual(["a-case", "b-case"]);
    expect(dataset.caseFiles.get("a-case")).toBe(join(root, "cases", "a-case.json"));
    expect(dataset.cases[0]?.title).toBeUndefined();
    expect(resolveReferenceFixturePath(dataset, dataset.cases[0]!)).toBe(
      join(root, "fixtures", "ref.png"),
    );
  });

  it("applies validation defaults when validation is omitted", () => {
    const root = tempDir();
    const casesDir = join(root, "cases");
    mkdirSync(casesDir, { recursive: true });
    writeFileSync(
      join(casesDir, "minimal.json"),
      JSON.stringify({
        id: "minimal",
        category: "cat",
        prompt: "p",
        model: { providerModelId: "m" },
        aspectRatio: "1:1",
        resolution: "1K",
      }),
    );
    writeFileSync(
      join(root, "dataset.json"),
      JSON.stringify({ schemaVersion: 1, name: "d", casesDir: "cases" }),
    );
    const dataset = loadDataset(join(root, "dataset.json"));
    expect(dataset.cases[0]?.validation).toEqual({
      expectedJobStatus: "captured",
      expectedMessageStatus: "completed",
      requireImageUrl: true,
      minBytes: 1,
      requireDecodableImage: true,
      aspectRatioTolerance: 0.08,
    });
    expect(dataset.cases[0]?.preferences).toEqual({});
  });

  it("rejects missing manifest, malformed JSON, and missing cases directory", () => {
    const root = tempDir();
    expect(() => loadDataset(join(root, "missing.json"))).toThrow(
      /Dataset manifest not found/,
    );

    const malformed = join(root, "bad.json");
    writeFileSync(malformed, "{not json");
    expect(() => loadDataset(malformed)).toThrow(/Could not parse dataset manifest/);

    const noCases = join(root, "empty");
    mkdirSync(noCases);
    writeFileSync(
      join(noCases, "dataset.json"),
      JSON.stringify({ schemaVersion: 1, name: "empty", casesDir: "cases" }),
    );
    expect(() => loadDataset(join(noCases, "dataset.json"))).toThrow(
      /cases directory not found/,
    );
  });

  it("rejects empty cases directories and malformed case files", () => {
    const root = tempDir();
    mkdirSync(join(root, "cases"));
    writeFileSync(
      join(root, "dataset.json"),
      JSON.stringify({ schemaVersion: 1, name: "empty", casesDir: "cases" }),
    );
    expect(() => loadDataset(join(root, "dataset.json"))).toThrow(
      /No case JSON files found/,
    );

    writeFileSync(join(root, "cases", "broken.json"), "{");
    expect(() => loadDataset(join(root, "dataset.json"))).toThrow(
      /Could not parse eval case/,
    );
  });

  it("rejects duplicate case ids and schema violations", () => {
    const root = tempDir();
    writeTestDataset(root, [makeCase("same-case")]);
    writeFileSync(
      join(root, "cases", "zz-duplicate.json"),
      JSON.stringify(makeCase("same-case")),
    );
    expect(() => loadDataset(join(root, "dataset.json"))).toThrow(
      /Duplicate eval case id "same-case"/,
    );

    const badRoot = tempDir();
    writeTestDataset(badRoot, [
      makeCase("Bad_ID", { category: "Not Kebab" }),
    ]);
    expect(() => loadDataset(join(badRoot, "dataset.json"))).toThrow(
      /Invalid eval case/,
    );
  });

  it("rejects self-reference and unknown continueFrom", () => {
    const root = tempDir();
    writeTestDataset(root, [
      makeCase("self-case", { continueFrom: "self-case" }),
    ]);
    expect(() => loadDataset(join(root, "dataset.json"))).toThrow(
      /continueFrom cannot reference itself/,
    );

    const unknownRoot = tempDir();
    writeTestDataset(unknownRoot, [
      makeCase("child-case", { continueFrom: "missing-parent" }),
    ]);
    expect(() => loadDataset(join(unknownRoot, "dataset.json"))).toThrow(
      /continues from unknown case/,
    );
  });

  it("rejects reference fixtures outside the dataset root or missing", () => {
    const root = tempDir();
    writeTestDataset(root, [
      makeCase("escape-case", { referenceImage: "../outside.png" }),
    ]);
    expect(() => loadDataset(join(root, "dataset.json"))).toThrow(
      /must stay inside the dataset directory/,
    );

    const missingRoot = tempDir();
    writeTestDataset(missingRoot, [
      makeCase("missing-ref", { referenceImage: "fixtures/nope.png" }),
    ]);
    expect(() => loadDataset(join(missingRoot, "dataset.json"))).toThrow(
      /referenceImage not found/,
    );
  });

  it("rejects casesDir outside the dataset root", () => {
    const root = tempDir();
    writeFileSync(
      join(root, "dataset.json"),
      JSON.stringify({ schemaVersion: 1, name: "d", casesDir: "../cases" }),
    );
    expect(() => loadDataset(join(root, "dataset.json"))).toThrow(
      /casesDir must stay inside the dataset directory/,
    );
  });
});

describe("createExecutionPlan", () => {
  it("orders prerequisites before dependents and computes ancestors", () => {
    const cases = [
      makeCase("child", { continueFrom: "parent" }),
      makeCase("unrelated"),
      makeCase("parent"),
      makeCase("grandchild", { continueFrom: "child" }),
    ];
    const plan = createExecutionPlan(cases, ["grandchild"]);
    expect(plan.ordered.map((item) => item.id)).toEqual([
      "parent",
      "child",
      "grandchild",
    ]);
    expect([...plan.targetedIds]).toEqual(["grandchild"]);
    expect(plan.ancestorsByCase.get("grandchild")).toEqual(["parent", "child"]);
    expect(plan.ancestorsByCase.get("child")).toEqual(["parent"]);
    expect(plan.ancestorsByCase.get("parent")).toEqual([]);
    expect(plan.childrenByCase.get("parent")).toEqual(["child"]);
    expect(plan.childrenByCase.get("child")).toEqual(["grandchild"]);
  });

  it("preserves dataset order among independent cases", () => {
    const cases = [makeCase("c"), makeCase("a"), makeCase("b")];
    const plan = createExecutionPlan(cases);
    expect(plan.ordered.map((item) => item.id)).toEqual(["c", "a", "b"]);
    expect([...plan.targetedIds]).toEqual(["c", "a", "b"]);
  });

  it("rejects unknown selected case ids", () => {
    expect(() => createExecutionPlan([makeCase("a")], ["nope"])).toThrow(
      /Unknown case id\(s\): nope/,
    );
  });

  it("rejects cycles in continueFrom", () => {
    const cases = [
      makeCase("a", { continueFrom: "b" }),
      makeCase("b", { continueFrom: "a" }),
    ];
    expect(() => createExecutionPlan(cases)).toThrow(/Cycle detected/);
  });
});
