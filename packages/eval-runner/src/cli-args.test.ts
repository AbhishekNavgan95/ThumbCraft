import { describe, expect, it } from "vitest";
import {
  CliArgsError,
  HELP_TEXT,
  parseCliArgs,
  type ParsedCli,
} from "./cli-args.js";
import { TOOL_VERSION } from "./version.js";

function parseError(argv: string[]): CliArgsError {
  try {
    parseCliArgs(argv);
  } catch (error) {
    expect(error).toBeInstanceOf(CliArgsError);
    return error as CliArgsError;
  }
  throw new Error(`Expected parseCliArgs(${JSON.stringify(argv)}) to throw`);
}

describe("parseCliArgs basics", () => {
  it("returns help for no args, explicit help, and help anywhere", () => {
    expect(parseCliArgs([])).toEqual({ kind: "help" });
    for (const argv of [
      ["--help"],
      ["-h"],
      ["help"],
      ["run", "--help"],
      ["case", "some-case", "-h"],
      ["pack", "--help"],
      ["report", "run-1", "--help"],
      ["review", "run-1", "case-a", "--help"],
    ]) {
      expect(parseCliArgs(argv)).toEqual({ kind: "help" });
    }
    expect(HELP_TEXT).toContain(`thumbcraft-eval ${TOOL_VERSION}`);
    expect(HELP_TEXT).toContain("thumbcraft-eval run");
    expect(HELP_TEXT).toContain("Exit codes:");
  });

  it("returns version for version commands and flags", () => {
    for (const argv of [["--version"], ["-v"], ["version"]]) {
      expect(parseCliArgs(argv)).toEqual({ kind: "version" });
    }
  });
});

describe("parseCliArgs commands", () => {
  it("parses run with defaults, separate values, and inline values", () => {
    expect(parseCliArgs(["run"])).toEqual({ kind: "run", options: {} });
    const parsed = parseCliArgs([
      "run",
      "--dataset",
      "custom/dataset.json",
      "--results-dir=tmp/results",
      "--packs-dir",
      "tmp/packs",
      "--model-id",
      "11111111-1111-4111-8111-111111111111",
    ]);
    expect(parsed).toEqual({
      kind: "run",
      options: {
        dataset: "custom/dataset.json",
        resultsDir: "tmp/results",
        packsDir: "tmp/packs",
        modelId: "11111111-1111-4111-8111-111111111111",
      },
    });
  });

  it("parses case with exactly one case id and run options", () => {
    expect(
      parseCliArgs([
        "case",
        "05-gaming",
        "--dataset",
        "d.json",
        "--results-dir",
        "r",
        "--packs-dir",
        "p",
        "--model-id",
        "22222222-2222-4222-8222-222222222222",
      ]),
    ).toEqual({
      kind: "case",
      caseId: "05-gaming",
      options: {
        dataset: "d.json",
        resultsDir: "r",
        packsDir: "p",
        modelId: "22222222-2222-4222-8222-222222222222",
      },
    });
    expect(parseError(["case"]).message).toMatch(/requires exactly one <caseId>/);
    expect(
      parseError(["case", "a", "b"]).message,
    ).toMatch(/requires exactly one <caseId>/);
  });

  it("parses pack with optional run id and only path options", () => {
    expect(parseCliArgs(["pack"])).toEqual({ kind: "pack", options: {} });
    expect(
      parseCliArgs([
        "pack",
        "run-123",
        "--results-dir",
        "out/results",
        "--packs-dir=out/packs",
      ]),
    ).toEqual({
      kind: "pack",
      runId: "run-123",
      options: { resultsDir: "out/results", packsDir: "out/packs" },
    });
    expect(parseError(["pack", "a", "b"]).message).toMatch(
      /at most one \[runId\]/,
    );
    expect(parseError(["pack", "--dataset", "x"]).message).toMatch(
      /Unknown option --dataset/,
    );
  });

  it("parses report flags and optional run id", () => {
    expect(parseCliArgs(["report"])).toEqual({
      kind: "report",
      options: { list: false, json: false },
    });
    expect(
      parseCliArgs([
        "report",
        "run-1",
        "--results-dir",
        "res",
        "--json",
      ]),
    ).toEqual({
      kind: "report",
      runId: "run-1",
      options: { list: false, json: true, resultsDir: "res" },
    });
    expect(parseCliArgs(["report", "--list", "--json"])).toEqual({
      kind: "report",
      options: { list: true, json: true },
    });
    expect(parseCliArgs(["report", "--list"])).toEqual({
      kind: "report",
      options: { list: true, json: false },
    });
    expect(
      parseError(["report", "--list", "run-1"]).message,
    ).toMatch(/does not accept a \[runId\]/);
    expect(parseError(["report", "a", "b"]).message).toMatch(
      /at most one \[runId\]/,
    );
    expect(parseError(["report", "--list=true"]).message).toMatch(
      /does not take a value/,
    );
  });

  it("parses review ids and repeated score/dimension-note flags", () => {
    const parsed = parseCliArgs([
      "review",
      "run-1",
      "case-a",
      "--reviewer",
      "Alice",
      "--verdict=pass",
      "--scores",
      "promptAdherence=5,composition=4",
      "--score",
      "visualQuality=3",
      "--score=textAccuracy=na",
      "--dimension-note",
      "composition=Good framing",
      "--dimension-note=promptAdherence=Matches brief",
      "--notes",
      "Overall solid",
      "--results-dir",
      "res",
    ]);
    expect(parsed).toEqual({
      kind: "review",
      runId: "run-1",
      caseId: "case-a",
      options: {
        reviewer: "Alice",
        verdict: "pass",
        scores: [
          "promptAdherence=5,composition=4",
          "visualQuality=3",
          "textAccuracy=na",
        ],
        dimensionNotes: [
          "composition=Good framing",
          "promptAdherence=Matches brief",
        ],
        notes: "Overall solid",
        resultsDir: "res",
      },
    });
    expect(parseError(["review", "run-1"]).message).toMatch(
      /requires <runId> and <caseId>/,
    );
    expect(parseError(["review", "run-1", "case-a", "extra"]).message).toMatch(
      /requires <runId> and <caseId>/,
    );
  });
});

describe("parseCliArgs validation", () => {
  it("rejects unknown commands, flags, missing values, and empty values", () => {
    expect(parseError(["bogus"]).message).toMatch(
      /Unknown command "bogus"\. Run "thumbcraft-eval --help" for usage\./,
    );
    expect(parseError(["run", "--wat", "x"]).message).toMatch(
      /Unknown option --wat for command "run"/,
    );
    expect(parseError(["run", "-x"]).message).toMatch(
      /Unknown option -x for command "run"/,
    );
    expect(parseError(["run", "extra"]).message).toMatch(
      /does not accept positional arguments/,
    );
    expect(parseError(["run", "--dataset"]).message).toMatch(
      /Option --dataset requires a value/,
    );
    expect(parseError(["run", "--dataset", "--model-id", "x"]).message).toMatch(
      /Option --dataset requires a value/,
    );
    expect(parseError(["run", "--dataset", "  "]).message).toMatch(
      /Option --dataset must not be empty/,
    );
    expect(parseError(["run", "--model-id"]).message).toMatch(
      /Option --model-id requires a value/,
    );
    expect(parseError(["review", "r", "c", "--reviewer="]).message).toMatch(
      /Option --reviewer must not be empty/,
    );
    expect(parseError(["report", "--unknown"]).message).toMatch(
      /Unknown option --unknown for command "report"/,
    );
  });

  it("supports -- to pass flag-like positionals and empty notes", () => {
    expect(parseCliArgs(["case", "--", "--weird-case"])).toEqual({
      kind: "case",
      caseId: "--weird-case",
      options: {},
    });
    const parsed: ParsedCli = parseCliArgs([
      "review",
      "run-1",
      "case-a",
      "--reviewer",
      "Bob",
      "--verdict",
      "fail",
      "--notes=",
    ]);
    expect(parsed).toEqual({
      kind: "review",
      runId: "run-1",
      caseId: "case-a",
      options: {
        reviewer: "Bob",
        verdict: "fail",
        scores: [],
        dimensionNotes: [],
        notes: "",
      },
    });
  });
});
