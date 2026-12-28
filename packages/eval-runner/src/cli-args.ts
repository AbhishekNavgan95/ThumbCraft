import { TOOL_VERSION } from "./version.js";

export class CliArgsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliArgsError";
  }
}

export interface PathCliOptions {
  dataset?: string;
  resultsDir?: string;
  packsDir?: string;
}

export interface RunCliOptions extends PathCliOptions {
  modelId?: string;
  structuralOnly?: boolean;
}

export interface JudgeCliOptions extends PathCliOptions {
  caseIds: string[];
}

export interface PackCliOptions {
  resultsDir?: string;
  packsDir?: string;
}

export interface ReportCliOptions {
  resultsDir?: string;
  list: boolean;
  json: boolean;
}

export interface ReviewCliOptions {
  resultsDir?: string;
  reviewer?: string;
  verdict?: string;
  scores: string[];
  dimensionNotes: string[];
  notes?: string;
}

export type ParsedCli =
  | { kind: "run"; options: RunCliOptions }
  | { kind: "case"; caseId: string; options: RunCliOptions }
  | { kind: "pack"; runId?: string; options: PackCliOptions }
  | { kind: "report"; runId?: string; options: ReportCliOptions }
  | { kind: "review"; runId: string; caseId: string; options: ReviewCliOptions }
  | { kind: "judge"; runId?: string; options: JudgeCliOptions }
  | { kind: "help" }
  | { kind: "version" };

export const HELP_TEXT = `thumbcraft-eval ${TOOL_VERSION} — manual golden-set evaluation CLI

Usage:
  thumbcraft-eval run [options]                     Run the full golden dataset
  thumbcraft-eval case <caseId> [options]           Run one case (+ its prerequisites)
  thumbcraft-eval pack [runId] [options]            Build a shareable proof pack + zip
  thumbcraft-eval report [runId] [options]          View a stored run summary
  thumbcraft-eval report --list [--json]            List stored runs
  thumbcraft-eval review <runId> <caseId> [options] Record manual review
  thumbcraft-eval judge [runId] [options]        Re-run LLM judge on stored images

Run options:
  --dataset <path>          Dataset manifest (default: evals/dataset.json)
  --results-dir <path>      Results directory (default: evals/results)
  --packs-dir <path>        Proof packs directory (default: evals/proof-packs)
  --model-id <uuid>         Override model lookup with a visible model UUID
  --structural-only         Skip LLM judge (structural validators only)

Judge options:
  --case <caseId>           Repeatable: judge only specific case(s)
  --results-dir <path>      Results directory

Pack/report options:
  --results-dir <path>      Results directory
  --packs-dir <path>        Proof packs directory (pack only)
  --list                    List stored runs (report only)
  --json                    Print JSON output (report only)

Review options:
  --reviewer <name>         Reviewer name (required non-interactively)
  --verdict <pass|fail>     Manual verdict (required non-interactively)
  --scores <k=v,...>        Dimension score assignments, e.g. promptAdherence=4,composition=3
  --score <dimension=1-5|na>  Repeatable dimension score assignment
  --dimension-note <dimension=note>  Repeatable per-dimension note
  --notes <text>            Overall review notes
  --results-dir <path>      Results directory

Auth is configured with environment variables (see packages/eval-runner/.env.example):
  EVAL_AUTH_TOKEN, or EVAL_EMAIL + EVAL_PASSWORD, or bootstrap accounts via
  MailHog OTP when neither is set. Set EVAL_ALLOW_BOOTSTRAP=true to allow
  extra bootstrap accounts when the configured account runs out of coins.

Exit codes:
  0  success (run/case: all targeted automated checks passed)
  1  failures, runtime error, or invalid eval config
  2  CLI usage error

More details: evals/README.md
`;

interface FlagDefinition {
  kind: "value" | "boolean";
  apply: (value: string | undefined, flagName: string) => void;
}

function requireNonEmpty(value: string | undefined, flagName: string): string {
  if (value === undefined) {
    throw new CliArgsError(`Option ${flagName} requires a value`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new CliArgsError(`Option ${flagName} must not be empty`);
  }
  return value;
}

function parseFlagsAndPositionals(
  command: string,
  args: string[],
  definitions: Record<string, FlagDefinition>,
): { positionals: string[]; seen: Set<string> } {
  const positionals: string[] = [];
  const seen = new Set<string>();
  let endOfOptions = false;

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (endOfOptions) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      endOfOptions = true;
      continue;
    }
    if (token === "-h" || token === "--help") {
      throw new CliArgsError("__HELP__");
    }
    if (token.startsWith("--")) {
      const eqIndex = token.indexOf("=");
      const name = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
      const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined;
      const definition = definitions[name];
      if (!definition) {
        throw new CliArgsError(`Unknown option ${name} for command "${command}"`);
      }
      seen.add(name);
      if (definition.kind === "boolean") {
        if (inlineValue !== undefined) {
          throw new CliArgsError(`Option ${name} does not take a value`);
        }
        definition.apply(undefined, name);
        continue;
      }
      if (inlineValue !== undefined) {
        definition.apply(inlineValue, name);
        continue;
      }
      const next = args[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new CliArgsError(`Option ${name} requires a value`);
      }
      definition.apply(next, name);
      index += 1;
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      throw new CliArgsError(`Unknown option ${token} for command "${command}"`);
    }
    positionals.push(token);
  }
  return { positionals, seen };
}

function commonPathFlags(
  options: {
    dataset?: string;
    resultsDir?: string;
    packsDir?: string;
    modelId?: string;
  },
  includeDataset: boolean,
): Record<string, FlagDefinition> {
  const definitions: Record<string, FlagDefinition> = {
    "--results-dir": {
      kind: "value",
      apply: (value, flag) => {
        options.resultsDir = requireNonEmpty(value, flag);
      },
    },
    "--packs-dir": {
      kind: "value",
      apply: (value, flag) => {
        options.packsDir = requireNonEmpty(value, flag);
      },
    },
  };
  if (includeDataset) {
    definitions["--dataset"] = {
      kind: "value",
      apply: (value, flag) => {
        options.dataset = requireNonEmpty(value, flag);
      },
    };
    definitions["--model-id"] = {
      kind: "value",
      apply: (value, flag) => {
        options.modelId = requireNonEmpty(value, flag);
      },
    };
  }
  return definitions;
}

export function parseCliArgs(argv: string[]): ParsedCli {
  if (argv.length === 0) return { kind: "help" };
  const first = argv[0]!;
  if (first === "--help" || first === "-h" || first === "help") {
    return { kind: "help" };
  }
  if (first === "--version" || first === "-v" || first === "version") {
    return { kind: "version" };
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    return { kind: "help" };
  }

  const rest = argv.slice(1);

  if (first === "run") {
    const options: RunCliOptions = {};
    const definitions = commonPathFlags(options, true);
    definitions["--structural-only"] = {
      kind: "boolean",
      apply: () => {
        options.structuralOnly = true;
      },
    };
    const { positionals } = parseFlagsAndPositionals(
      "run",
      rest,
      definitions,
    );
    if (positionals.length > 0) {
      throw new CliArgsError(
        `Command "run" does not accept positional arguments (received "${positionals[0]}"); use "case <caseId>" for one case`,
      );
    }
    return { kind: "run", options };
  }

  if (first === "case") {
    const options: RunCliOptions = {};
    const definitions = commonPathFlags(options, true);
    definitions["--structural-only"] = {
      kind: "boolean",
      apply: () => {
        options.structuralOnly = true;
      },
    };
    const { positionals } = parseFlagsAndPositionals(
      "case",
      rest,
      definitions,
    );
    if (positionals.length !== 1) {
      throw new CliArgsError(
        'Command "case" requires exactly one <caseId> argument',
      );
    }
    return { kind: "case", caseId: positionals[0]!, options };
  }

  if (first === "pack") {
    const options: PackCliOptions = {};
    const { positionals } = parseFlagsAndPositionals(
      "pack",
      rest,
      commonPathFlags(options, false),
    );
    if (positionals.length > 1) {
      throw new CliArgsError(
        'Command "pack" accepts at most one [runId] argument',
      );
    }
    return { kind: "pack", ...(positionals[0] ? { runId: positionals[0] } : {}), options };
  }

  if (first === "report") {
    const options: ReportCliOptions = { list: false, json: false };
    const definitions = commonPathFlags(options, false);
    definitions["--list"] = {
      kind: "boolean",
      apply: () => {
        options.list = true;
      },
    };
    definitions["--json"] = {
      kind: "boolean",
      apply: () => {
        options.json = true;
      },
    };
    const { positionals } = parseFlagsAndPositionals("report", rest, definitions);
    if (positionals.length > 1) {
      throw new CliArgsError(
        'Command "report" accepts at most one [runId] argument',
      );
    }
    if (options.list && positionals.length > 0) {
      throw new CliArgsError(
        'Command "report --list" does not accept a [runId] argument',
      );
    }
    return { kind: "report", ...(positionals[0] ? { runId: positionals[0] } : {}), options };
  }

  if (first === "judge") {
    const options: JudgeCliOptions = { caseIds: [] };
    const definitions = commonPathFlags(options, false);
    definitions["--case"] = {
      kind: "value",
      apply: (value, flag) => {
        options.caseIds.push(requireNonEmpty(value, flag));
      },
    };
    const { positionals } = parseFlagsAndPositionals("judge", rest, definitions);
    if (positionals.length > 1) {
      throw new CliArgsError(
        'Command "judge" accepts at most one [runId] argument',
      );
    }
    return {
      kind: "judge",
      ...(positionals[0] ? { runId: positionals[0] } : {}),
      options,
    };
  }

  if (first === "review") {
    const options: ReviewCliOptions = { scores: [], dimensionNotes: [] };
    const definitions = commonPathFlags(options, false);
    definitions["--reviewer"] = {
      kind: "value",
      apply: (value, flag) => {
        options.reviewer = requireNonEmpty(value, flag);
      },
    };
    definitions["--verdict"] = {
      kind: "value",
      apply: (value, flag) => {
        options.verdict = requireNonEmpty(value, flag);
      },
    };
    definitions["--scores"] = {
      kind: "value",
      apply: (value, flag) => {
        options.scores.push(requireNonEmpty(value, flag));
      },
    };
    definitions["--score"] = {
      kind: "value",
      apply: (value, flag) => {
        options.scores.push(requireNonEmpty(value, flag));
      },
    };
    definitions["--dimension-note"] = {
      kind: "value",
      apply: (value, flag) => {
        options.dimensionNotes.push(requireNonEmpty(value, flag));
      },
    };
    definitions["--notes"] = {
      kind: "value",
      apply: (value) => {
        options.notes = value ?? "";
      },
    };
    const { positionals } = parseFlagsAndPositionals("review", rest, definitions);
    if (positionals.length !== 2) {
      throw new CliArgsError(
        'Command "review" requires <runId> and <caseId> arguments',
      );
    }
    return {
      kind: "review",
      runId: positionals[0]!,
      caseId: positionals[1]!,
      options,
    };
  }

  throw new CliArgsError(
    `Unknown command "${first}". Run "thumbcraft-eval --help" for usage.`,
  );
}
