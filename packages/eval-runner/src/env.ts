import { existsSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";

export class EvalConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalConfigError";
  }
}

export type EvalAuthMode = "token" | "credentials" | "bootstrap";

export interface EvalJudgeConfig {
  enabled: boolean;
  provider: "openai";
  model: string;
  apiKey: string | null;
  baseUrl: string;
  timeoutMs: number;
}

export interface EvalConfig {
  repoRoot: string;
  apiBaseUrl: string;
  structuralOnly: boolean;
  judge: EvalJudgeConfig;
  auth: {
    mode: EvalAuthMode;
    token: string | null;
    email: string | null;
    password: string | null;
    allowBootstrap: boolean;
  };
  mailhogUrl: string;
  bootstrapEmailDomain: string;
  pollIntervalMs: number;
  pollTimeoutMs: number;
  maxConsecutivePollErrors: number;
  apiTimeoutMs: number;
  downloadTimeoutMs: number;
  otpTimeoutMs: number;
  accountReadyTimeoutMs: number;
  bootstrapPollIntervalMs: number;
  modelIdOverride: string | null;
  datasetPath: string;
  resultsDir: string;
  packsDir: string;
}

export type EnvRecord = Record<string, string | undefined>;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function optionalString(env: EnvRecord, key: string): string | null {
  const raw = env[key];
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parsePositiveInt(
  env: EnvRecord,
  key: string,
  fallback: number,
): number {
  const raw = optionalString(env, key);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new EvalConfigError(`${key} must be a positive integer, received "${raw}"`);
  }
  return value;
}

function parseOptionalBoolean(
  env: EnvRecord,
  key: string,
): boolean | undefined {
  const raw = optionalString(env, key);
  if (raw === null) return undefined;
  const normalized = raw.toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new EvalConfigError(
    `${key} must be a boolean (true/false), received "${raw}"`,
  );
}

function parseUrl(
  env: EnvRecord,
  key: string,
  fallback: string,
  options: { stripTrailingSlash?: boolean } = {},
): string {
  const raw = optionalString(env, key) ?? fallback;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new EvalConfigError(`${key} must be a valid URL, received "${raw}"`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new EvalConfigError(`${key} must use http or https: "${raw}"`);
  }
  const normalized = url.toString();
  return options.stripTrailingSlash
    ? normalized.replace(/\/+$/, "")
    : normalized.replace(/\/+$/, "");
}

function resolvePathValue(repoRoot: string, value: string): string {
  return isAbsolute(value) ? resolve(value) : resolve(repoRoot, value);
}

export interface EvalPaths {
  repoRoot: string;
  datasetPath: string;
  resultsDir: string;
  packsDir: string;
}

export interface LoadEvalConfigOptions {
  repoRoot: string;
  env?: EnvRecord;
  structuralOnly?: boolean;
}

/**
 * Reads only filesystem-related eval paths. Offline commands (report, pack,
 * review) use this so they do not require API/auth environment variables.
 */
export function loadEvalPaths(options: LoadEvalConfigOptions): EvalPaths {
  const { repoRoot } = options;
  const env = options.env ?? (process.env as EnvRecord);
  return {
    repoRoot,
    datasetPath: resolvePathValue(
      repoRoot,
      optionalString(env, "EVAL_DATASET") ?? "evals/dataset.json",
    ),
    resultsDir: resolvePathValue(
      repoRoot,
      optionalString(env, "EVAL_RESULTS_DIR") ?? "evals/results",
    ),
    packsDir: resolvePathValue(
      repoRoot,
      optionalString(env, "EVAL_PACKS_DIR") ?? "evals/proof-packs",
    ),
  };
}

export function loadEvalConfig(options: LoadEvalConfigOptions): EvalConfig {
  const { repoRoot } = options;
  const env = options.env ?? (process.env as EnvRecord);
  const paths = loadEvalPaths({ repoRoot, env });

  const apiBaseUrl = parseUrl(
    env,
    "EVAL_API_BASE_URL",
    "http://localhost:3000",
    { stripTrailingSlash: true },
  );
  const mailhogUrl = parseUrl(
    env,
    "EVAL_MAILHOG_URL",
    "http://localhost:8025",
    { stripTrailingSlash: true },
  );

  const token = optionalString(env, "EVAL_AUTH_TOKEN");
  const email = optionalString(env, "EVAL_EMAIL");
  const password = optionalString(env, "EVAL_PASSWORD");
  if ((email !== null) !== (password !== null)) {
    throw new EvalConfigError(
      "EVAL_EMAIL and EVAL_PASSWORD must both be set when using credentials auth",
    );
  }

  const explicitBootstrap = parseOptionalBoolean(env, "EVAL_ALLOW_BOOTSTRAP");
  let mode: EvalAuthMode;
  let allowBootstrap: boolean;
  if (token !== null) {
    mode = "token";
    allowBootstrap = explicitBootstrap === true;
  } else if (email !== null && password !== null) {
    mode = "credentials";
    allowBootstrap = explicitBootstrap === true;
  } else {
    if (explicitBootstrap === false) {
      throw new EvalConfigError(
        "No auth configured: set EVAL_AUTH_TOKEN, EVAL_EMAIL + EVAL_PASSWORD, or allow bootstrap with EVAL_ALLOW_BOOTSTRAP=true",
      );
    }
    mode = "bootstrap";
    allowBootstrap = true;
  }

  const bootstrapEmailDomain =
    optionalString(env, "EVAL_BOOTSTRAP_EMAIL_DOMAIN") ?? "eval.thumbcraft.local";
  if (!/^[A-Za-z0-9.-]+$/.test(bootstrapEmailDomain)) {
    throw new EvalConfigError(
      `EVAL_BOOTSTRAP_EMAIL_DOMAIN is invalid: "${bootstrapEmailDomain}"`,
    );
  }

  const modelIdOverride = optionalString(env, "EVAL_MODEL_ID");
  if (modelIdOverride !== null && !UUID_RE.test(modelIdOverride)) {
    throw new EvalConfigError(
      `EVAL_MODEL_ID must be a UUID, received "${modelIdOverride}"`,
    );
  }

  const judgeApiKey =
    optionalString(env, "EVAL_JUDGE_API_KEY") ??
    optionalString(env, "OPENAI_API_KEY");
  const explicitJudgeEnabled = parseOptionalBoolean(env, "EVAL_LLM_JUDGE_ENABLED");
  const judgeEnabled =
    options.structuralOnly === true
      ? false
      : explicitJudgeEnabled !== undefined
        ? explicitJudgeEnabled
        : judgeApiKey !== null;

  const judgeModel =
    optionalString(env, "EVAL_JUDGE_MODEL") ?? "gpt-4o-mini";
  const judgeBaseUrl = parseUrl(
    env,
    "EVAL_JUDGE_BASE_URL",
    "https://api.openai.com/v1",
    { stripTrailingSlash: true },
  );
  const judgeTimeoutMs = parsePositiveInt(env, "EVAL_JUDGE_TIMEOUT_MS", 90_000);

  if (judgeEnabled && judgeApiKey === null) {
    throw new EvalConfigError(
      "LLM judge is enabled but no API key was found. Set EVAL_JUDGE_API_KEY or OPENAI_API_KEY, or disable with EVAL_LLM_JUDGE_ENABLED=false or --structural-only",
    );
  }

  return {
    repoRoot,
    structuralOnly: options.structuralOnly === true,
    judge: {
      enabled: judgeEnabled,
      provider: "openai",
      model: judgeModel,
      apiKey: judgeApiKey,
      baseUrl: judgeBaseUrl,
      timeoutMs: judgeTimeoutMs,
    },
    apiBaseUrl,
    auth: {
      mode,
      token,
      email,
      password,
      allowBootstrap,
    },
    mailhogUrl,
    bootstrapEmailDomain,
    pollIntervalMs: parsePositiveInt(env, "EVAL_POLL_INTERVAL_MS", 1500),
    pollTimeoutMs: parsePositiveInt(env, "EVAL_POLL_TIMEOUT_MS", 180_000),
    maxConsecutivePollErrors: parsePositiveInt(
      env,
      "EVAL_MAX_CONSECUTIVE_POLL_ERRORS",
      3,
    ),
    apiTimeoutMs: parsePositiveInt(env, "EVAL_API_TIMEOUT_MS", 30_000),
    downloadTimeoutMs: parsePositiveInt(
      env,
      "EVAL_DOWNLOAD_TIMEOUT_MS",
      60_000,
    ),
    otpTimeoutMs: parsePositiveInt(env, "EVAL_OTP_TIMEOUT_MS", 20_000),
    accountReadyTimeoutMs: parsePositiveInt(
      env,
      "EVAL_ACCOUNT_READY_TIMEOUT_MS",
      20_000,
    ),
    bootstrapPollIntervalMs: parsePositiveInt(
      env,
      "EVAL_BOOTSTRAP_POLL_INTERVAL_MS",
      500,
    ),
    modelIdOverride,
    datasetPath: paths.datasetPath,
    resultsDir: paths.resultsDir,
    packsDir: paths.packsDir,
  };
}

/**
 * Loads `packages/eval-runner/.env` first, then the repository root `.env`.
 * Shell environment variables are never overridden.
 */
export function loadDotenvFiles(repoRoot: string): void {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const packageRoot = resolve(moduleDir, "..");
  for (const candidate of [
    resolve(packageRoot, ".env"),
    resolve(repoRoot, ".env"),
  ]) {
    if (existsSync(candidate)) {
      loadDotenv({ path: candidate, override: false });
    }
  }
}
