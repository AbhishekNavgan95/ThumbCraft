import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EvalConfigError,
  loadEvalConfig,
  loadEvalPaths,
} from "./env.js";

const repoRoot = resolve("C:/repo-root-for-tests");

describe("loadEvalPaths", () => {
  it("resolves default paths from the repository root", () => {
    expect(loadEvalPaths({ repoRoot, env: {} })).toEqual({
      repoRoot,
      datasetPath: join(repoRoot, "evals", "dataset.json"),
      resultsDir: join(repoRoot, "evals", "results"),
      packsDir: join(repoRoot, "evals", "proof-packs"),
    });
  });

  it("resolves relative environment overrides and keeps absolute paths", () => {
    const absolute = resolve("C:/tmp/custom-results");
    const paths = loadEvalPaths({
      repoRoot,
      env: {
        EVAL_DATASET: "custom/dataset.json",
        EVAL_RESULTS_DIR: absolute,
        EVAL_PACKS_DIR: "custom-packs",
      },
    });
    expect(paths.datasetPath).toBe(join(repoRoot, "custom", "dataset.json"));
    expect(paths.resultsDir).toBe(absolute);
    expect(paths.packsDir).toBe(join(repoRoot, "custom-packs"));
  });

  it("does not require auth variables", () => {
    expect(() => loadEvalPaths({ repoRoot, env: {} })).not.toThrow();
  });
});

describe("loadEvalConfig", () => {
  it("defaults to bootstrap auth when no auth env is provided", () => {
    const config = loadEvalConfig({ repoRoot, env: {} });
    expect(config.apiBaseUrl).toBe("http://localhost:3000");
    expect(config.mailhogUrl).toBe("http://localhost:8025");
    expect(config.auth).toEqual({
      mode: "bootstrap",
      token: null,
      email: null,
      password: null,
      allowBootstrap: true,
    });
    expect(config.bootstrapEmailDomain).toBe("eval.thumbcraft.local");
    expect(config.pollIntervalMs).toBe(1500);
    expect(config.pollTimeoutMs).toBe(180_000);
    expect(config.maxConsecutivePollErrors).toBe(3);
    expect(config.apiTimeoutMs).toBe(30_000);
    expect(config.downloadTimeoutMs).toBe(60_000);
    expect(config.otpTimeoutMs).toBe(20_000);
    expect(config.accountReadyTimeoutMs).toBe(20_000);
    expect(config.bootstrapPollIntervalMs).toBe(500);
    expect(config.modelIdOverride).toBeNull();
  });

  it("prefers token auth and disables extra bootstrap unless explicitly enabled", () => {
    const tokenConfig = loadEvalConfig({
      repoRoot,
      env: { EVAL_AUTH_TOKEN: "token-123" },
    });
    expect(tokenConfig.auth.mode).toBe("token");
    expect(tokenConfig.auth.token).toBe("token-123");
    expect(tokenConfig.auth.allowBootstrap).toBe(false);

    const bootstrapTokenConfig = loadEvalConfig({
      repoRoot,
      env: { EVAL_AUTH_TOKEN: "token-123", EVAL_ALLOW_BOOTSTRAP: "true" },
    });
    expect(bootstrapTokenConfig.auth.allowBootstrap).toBe(true);
  });

  it("uses credentials auth when email and password are provided", () => {
    const config = loadEvalConfig({
      repoRoot,
      env: { EVAL_EMAIL: "user@example.com", EVAL_PASSWORD: "secret" },
    });
    expect(config.auth.mode).toBe("credentials");
    expect(config.auth.email).toBe("user@example.com");
    expect(config.auth.password).toBe("secret");
    expect(config.auth.allowBootstrap).toBe(false);
  });

  it("rejects partial credentials and explicitly disabled auth", () => {
    expect(() =>
      loadEvalConfig({ repoRoot, env: { EVAL_EMAIL: "user@example.com" } }),
    ).toThrow(/EVAL_EMAIL and EVAL_PASSWORD must both be set/);
    expect(() =>
      loadEvalConfig({ repoRoot, env: { EVAL_PASSWORD: "secret" } }),
    ).toThrow(/EVAL_EMAIL and EVAL_PASSWORD must both be set/);
    expect(() =>
      loadEvalConfig({ repoRoot, env: { EVAL_ALLOW_BOOTSTRAP: "false" } }),
    ).toThrow(/No auth configured/);
  });

  it("parses custom values and validates URLs, integers, booleans, and model ids", () => {
    const uuid = "11111111-1111-4111-8111-111111111111";
    const config = loadEvalConfig({
      repoRoot,
      env: {
        EVAL_API_BASE_URL: "https://gateway.example.test/prefix/",
        EVAL_MAILHOG_URL: "http://mailhog.example.test:8025/",
        EVAL_BOOTSTRAP_EMAIL_DOMAIN: "evals.example.test",
        EVAL_POLL_INTERVAL_MS: "250",
        EVAL_POLL_TIMEOUT_MS: "9000",
        EVAL_MAX_CONSECUTIVE_POLL_ERRORS: "4",
        EVAL_API_TIMEOUT_MS: "1200",
        EVAL_DOWNLOAD_TIMEOUT_MS: "3400",
        EVAL_OTP_TIMEOUT_MS: "5600",
        EVAL_ACCOUNT_READY_TIMEOUT_MS: "7800",
        EVAL_BOOTSTRAP_POLL_INTERVAL_MS: "100",
        EVAL_MODEL_ID: uuid,
        EVAL_DATASET: "alt/dataset.json",
        EVAL_RESULTS_DIR: "alt/results",
        EVAL_PACKS_DIR: "alt/packs",
      },
    });
    expect(config.apiBaseUrl).toBe("https://gateway.example.test/prefix");
    expect(config.mailhogUrl).toBe("http://mailhog.example.test:8025");
    expect(config.bootstrapEmailDomain).toBe("evals.example.test");
    expect(config.pollIntervalMs).toBe(250);
    expect(config.pollTimeoutMs).toBe(9000);
    expect(config.maxConsecutivePollErrors).toBe(4);
    expect(config.apiTimeoutMs).toBe(1200);
    expect(config.downloadTimeoutMs).toBe(3400);
    expect(config.otpTimeoutMs).toBe(5600);
    expect(config.accountReadyTimeoutMs).toBe(7800);
    expect(config.bootstrapPollIntervalMs).toBe(100);
    expect(config.modelIdOverride).toBe(uuid);
    expect(config.datasetPath).toBe(join(repoRoot, "alt", "dataset.json"));
    expect(config.resultsDir).toBe(join(repoRoot, "alt", "results"));
    expect(config.packsDir).toBe(join(repoRoot, "alt", "packs"));
  });

  it("rejects invalid configuration values", () => {
    const invalidEnvs: Array<[Record<string, string>, RegExp]> = [
      [{ EVAL_API_BASE_URL: "not a url" }, /EVAL_API_BASE_URL must be a valid URL/],
      [{ EVAL_API_BASE_URL: "ftp://example.com" }, /EVAL_API_BASE_URL must use http or https/],
      [{ EVAL_POLL_INTERVAL_MS: "0" }, /EVAL_POLL_INTERVAL_MS must be a positive integer/],
      [{ EVAL_POLL_TIMEOUT_MS: "abc" }, /EVAL_POLL_TIMEOUT_MS must be a positive integer/],
      [{ EVAL_ALLOW_BOOTSTRAP: "maybe" }, /EVAL_ALLOW_BOOTSTRAP must be a boolean/],
      [{ EVAL_MODEL_ID: "not-a-uuid" }, /EVAL_MODEL_ID must be a UUID/],
      [{ EVAL_BOOTSTRAP_EMAIL_DOMAIN: "bad domain!" }, /EVAL_BOOTSTRAP_EMAIL_DOMAIN is invalid/],
    ];
    for (const [env, pattern] of invalidEnvs) {
      expect(() => loadEvalConfig({ repoRoot, env })).toThrow(EvalConfigError);
      expect(() => loadEvalConfig({ repoRoot, env })).toThrow(pattern);
    }
  });
});
