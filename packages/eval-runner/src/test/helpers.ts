import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EvalApiClient,
  GenerateRequestMeta,
  AuthTokenResponse,
  RequestMeta,
  UploadReferenceInput,
} from "../api-client.js";
import type {
  CaseValidationRules,
  EvalCase,
  EvalCaseResult,
  GenerateApiResponse,
  GenerateRequestPayload,
  ImageDownload,
  JobPollResponse,
  ModelSummary,
  QuoteResult,
  UploadReferenceResponse,
  WalletSummary,
} from "../types.js";

export function makeTempDir(prefix = "thumbcraft-eval-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export function makePng(width = 1024, height = 576, totalBytes = 64): Buffer {
  const buffer = Buffer.alloc(Math.max(24, totalBytes));
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write("IHDR", 12, "ascii");
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

export const defaultValidation: CaseValidationRules = {
  expectedJobStatus: "captured",
  expectedMessageStatus: "completed",
  requireImageUrl: true,
  minBytes: 1,
  requireDecodableImage: true,
  minWidth: 512,
  minHeight: 512,
  aspectRatioTolerance: 0.08,
  maxLatencyMs: 180_000,
};

export function makeCase(
  id: string,
  overrides: Partial<EvalCase> = {},
): EvalCase {
  return {
    id,
    title: `Case ${id}`,
    category: "test-category",
    prompt: `Prompt for ${id}`,
    preferences: { includeText: "No" },
    model: { providerModelId: "gemini-test" },
    aspectRatio: "16:9",
    resolution: "1K",
    validation: { ...defaultValidation },
    ...overrides,
  };
}

export function writeTestDataset(
  rootDir: string,
  cases: EvalCase[],
  manifestOverrides: Record<string, unknown> = {},
): string {
  const casesDir = join(rootDir, "cases");
  mkdirSync(casesDir, { recursive: true });
  for (const evalCase of cases) {
    writeFileSync(
      join(casesDir, `${evalCase.id}.json`),
      `${JSON.stringify(evalCase, null, 2)}\n`,
      "utf8",
    );
  }
  const manifestPath = join(rootDir, "dataset.json");
  writeFileSync(
    manifestPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        name: "test-dataset",
        title: "Test Dataset",
        casesDir: "cases",
        ...manifestOverrides,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  return manifestPath;
}

export function createFakeClock(startMs = 1_700_000_000_000): {
  now: () => number;
  advance: (ms: number) => void;
  sleep: (ms: number) => Promise<void>;
  set: (ms: number) => void;
} {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
    sleep: async (ms: number) => {
      current += ms;
      await Promise.resolve();
    },
    set: (ms: number) => {
      current = ms;
    },
  };
}

export function createSequentialId(prefix = "00000000-0000-4000-8000-"): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    const suffix = String(counter).padStart(12, "0");
    return `${prefix}${suffix}`;
  };
}

export interface FakeEvalApiOptions {
  models?: ModelSummary[];
  wallet?: WalletSummary;
  coinCost?: number;
  imageBuffer?: Buffer;
  signup?: EvalApiClient["signup"];
  verifyOtp?: EvalApiClient["verifyOtp"];
  login?: EvalApiClient["login"];
  listModels?: EvalApiClient["listModels"];
  uploadReference?: EvalApiClient["uploadReference"];
  generate?: EvalApiClient["generate"];
  getJob?: EvalApiClient["getJob"];
  getWallet?: EvalApiClient["getWallet"];
  getQuote?: EvalApiClient["getQuote"];
  downloadImage?: EvalApiClient["downloadImage"];
}

export class FakeEvalApi implements EvalApiClient {
  calls: Array<{ method: string; args: unknown[] }> = [];
  private readonly options: FakeEvalApiOptions;
  private generateCount = 0;

  constructor(options: FakeEvalApiOptions = {}) {
    this.options = options;
  }

  private record(method: string, args: unknown[]): void {
    this.calls.push({ method, args });
  }

  callsOf(method: string): Array<{ method: string; args: unknown[] }> {
    return this.calls.filter((call) => call.method === method);
  }

  async signup(
    input: { name: string; email: string; password: string },
    meta?: RequestMeta,
  ): Promise<{ email?: string; message?: string }> {
    this.record("signup", [input, meta]);
    if (this.options.signup) return this.options.signup(input, meta);
    return { email: input.email, message: "OTP sent" };
  }

  async verifyOtp(input: {
    email: string;
    otp: string;
  }): Promise<AuthTokenResponse> {
    this.record("verifyOtp", [input]);
    if (this.options.verifyOtp) return this.options.verifyOtp(input);
    return { token: `token-${input.email}`, user: { id: "user-1", name: "Test" } };
  }

  async login(input: {
    email: string;
    password: string;
  }): Promise<AuthTokenResponse> {
    this.record("login", [input]);
    if (this.options.login) return this.options.login(input);
    return { token: "login-token", user: { id: "user-login", name: "Login User" } };
  }

  async listModels(token: string): Promise<ModelSummary[]> {
    this.record("listModels", [token]);
    if (this.options.listModels) return this.options.listModels(token);
    return (
      this.options.models ?? [
        {
          id: "11111111-1111-4111-8111-111111111111",
          provider: "gemini",
          providerModelId: "gemini-test",
          title: "Gemini Test",
          supportedAspectRatios: ["16:9", "1:1", "9:16"],
          supportedResolutions: ["1K"],
          visible: true,
        },
      ]
    );
  }

  async uploadReference(
    token: string,
    input: UploadReferenceInput,
    meta?: RequestMeta,
  ): Promise<UploadReferenceResponse> {
    this.record("uploadReference", [token, input, meta]);
    if (this.options.uploadReference) {
      return this.options.uploadReference(token, input, meta);
    }
    return { url: `https://cdn.example/uploads/${input.filename}`, size: input.buffer.length };
  }

  async generate(
    token: string,
    payload: GenerateRequestPayload,
    meta: GenerateRequestMeta,
  ): Promise<GenerateApiResponse> {
    this.record("generate", [token, payload, meta]);
    if (this.options.generate) return this.options.generate(token, payload, meta);
    this.generateCount += 1;
    const n = this.generateCount;
    return {
      session: {
        id: payload.sessionId ?? `session-${n}`,
        latestInteractionId: null,
        latestMessageId: null,
        latestAssistantMessageId: null,
      },
      job: {
        id: `job-${n}`,
        status: "reserved",
        coinCost: this.options.coinCost ?? 5,
        billing: "reserved_then_capture_via_event",
      },
      assistantMessage: { id: `assistant-${n}`, status: "queued" },
      userMessage: { id: `user-${n}`, status: "completed" },
      providerInput: "provider input",
      isFirstTurn: !payload.sessionId,
    };
  }

  async getJob(
    token: string,
    jobId: string,
    meta?: RequestMeta,
  ): Promise<JobPollResponse> {
    this.record("getJob", [token, jobId, meta]);
    if (this.options.getJob) return this.options.getJob(token, jobId, meta);
    return {
      job: { id: jobId, status: "captured", error: null, completedAt: new Date().toISOString() },
      message: {
        id: "assistant-1",
        status: "completed",
        imageUrl: "https://cdn.example/generated/image.png",
        mimeType: "image/png",
        width: 1024,
        height: 576,
        error: null,
        completedAt: new Date().toISOString(),
      },
    };
  }

  async getWallet(token: string): Promise<WalletSummary> {
    this.record("getWallet", [token]);
    if (this.options.getWallet) return this.options.getWallet(token);
    return this.options.wallet ?? { balanceCoins: 1000, reservedCoins: 0 };
  }

  async getQuote(
    token: string,
    kind: "generation" | "prompt_enhance",
  ): Promise<QuoteResult> {
    this.record("getQuote", [token, kind]);
    if (this.options.getQuote) return this.options.getQuote(token, kind);
    return { kind, coinCost: this.options.coinCost ?? 5 };
  }

  async downloadImage(
    url: string,
    meta?: RequestMeta,
  ): Promise<ImageDownload> {
    this.record("downloadImage", [url, meta]);
    if (this.options.downloadImage) return this.options.downloadImage(url, meta);
    const buffer = this.options.imageBuffer ?? makePng(1024, 576);
    return {
      attempted: true,
      ok: true,
      status: 200,
      contentType: "image/png",
      bytes: buffer.length,
      buffer,
      error: null,
      durationMs: 12,
      finalUrl: url,
    };
  }
}

export function makeCaseResult(
  runId: string,
  caseId: string,
  overrides: Partial<EvalCaseResult> = {},
): EvalCaseResult {
  const startedAt = "2026-01-02T03:04:05.000Z";
  const base: EvalCaseResult = {
    schemaVersion: 1,
    runId,
    caseId,
    title: `Case ${caseId}`,
    category: "test-category",
    targeted: true,
    dependency: { continueFrom: null, ancestors: [] },
    passed: true,
    structuralPassed: true,
    judge: null,
    failureReasons: [],
    validation: [],
    error: null,
    startedAt,
    finishedAt: startedAt,
    durationMs: 0,
    latencyMs: 1000,
    timings: {
      generateRequestMs: 100,
      pollDurationMs: 500,
      imageDownloadMs: 12,
      pollCount: 1,
    },
    accountId: "configured-token",
    model: {
      id: "11111111-1111-4111-8111-111111111111",
      provider: "gemini",
      providerModelId: "gemini-test",
      title: "Gemini Test",
    },
    session: {
      id: `session-${caseId}`,
      sourceCaseId: null,
      isFollowUp: false,
    },
    reference: null,
    request: null,
    response: null,
    job: { status: "captured", error: null, completedAt: startedAt },
    message: {
      status: "completed",
      imageUrl: `https://cdn.example/${caseId}.png`,
      mimeType: "image/png",
      width: 1024,
      height: 576,
      error: null,
      completedAt: startedAt,
    },
    image: {
      url: `https://cdn.example/${caseId}.png`,
      localPath: `images/${caseId}.png`,
      downloadStatus: 200,
      downloadError: null,
      contentType: "image/png",
      bytes: 64,
      format: "png",
      width: 1024,
      height: 576,
      sha256: "a".repeat(64),
    },
    ...overrides,
  };
  if (
    overrides.structuralPassed === undefined &&
    overrides.passed !== undefined
  ) {
    base.structuralPassed = overrides.passed;
  }
  return base;
}
