import type {
  GenerateApiResponse,
  GenerateRequestPayload,
  ImageDownload,
  JobPollResponse,
  ModelSummary,
  QuoteResult,
  UploadReferenceResponse,
  WalletSummary,
} from "./types.js";

export interface PublicUserLike {
  id?: string;
  email?: string;
  name?: string;
  role?: string;
}

export interface AuthTokenResponse {
  token: string;
  user?: PublicUserLike | null;
  message?: string;
}

export class ApiError extends Error {
  readonly status: number | null;
  readonly code: string | null;
  readonly details: unknown;
  readonly body: unknown;
  readonly transient: boolean;

  constructor(
    message: string,
    options: {
      status?: number | null;
      code?: string | null;
      details?: unknown;
      body?: unknown;
      transient?: boolean;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ApiError";
    this.status = options.status ?? null;
    this.code = options.code ?? null;
    this.details = options.details;
    this.body = options.body;
    this.transient =
      options.transient ??
      (options.status === 429 ||
        (typeof options.status === "number" && options.status >= 500));
  }
}

export interface RequestMeta {
  correlationId?: string;
}

export interface GenerateRequestMeta extends RequestMeta {
  idempotencyKey: string;
  correlationId: string;
}

export interface UploadReferenceInput {
  buffer: Buffer;
  filename: string;
  contentType: string;
}

export interface EvalApiClient {
  signup(
    input: { name: string; email: string; password: string },
    meta?: RequestMeta,
  ): Promise<{ email?: string; message?: string }>;
  verifyOtp(input: { email: string; otp: string }): Promise<AuthTokenResponse>;
  login(input: { email: string; password: string }): Promise<AuthTokenResponse>;
  listModels(token: string): Promise<ModelSummary[]>;
  uploadReference(
    token: string,
    input: UploadReferenceInput,
    meta?: RequestMeta,
  ): Promise<UploadReferenceResponse>;
  generate(
    token: string,
    payload: GenerateRequestPayload,
    meta: GenerateRequestMeta,
  ): Promise<GenerateApiResponse>;
  getJob(
    token: string,
    jobId: string,
    meta?: RequestMeta,
  ): Promise<JobPollResponse>;
  getWallet(token: string): Promise<WalletSummary>;
  getQuote(
    token: string,
    kind: "generation" | "prompt_enhance",
  ): Promise<QuoteResult>;
  downloadImage(url: string, meta?: RequestMeta): Promise<ImageDownload>;
}

export interface HttpEvalClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  downloadTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface JsonRequestOptions {
  method: "GET" | "POST" | "PATCH";
  path: string;
  token?: string;
  body?: unknown;
  form?: FormData;
  headers?: Record<string, string>;
  timeoutMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pickServerMessage(body: unknown): string | null {
  if (!isRecord(body)) return null;
  if (typeof body.error === "string" && body.error.trim()) return body.error;
  if (typeof body.message === "string" && body.message.trim()) return body.message;
  return null;
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

export function isTransientApiError(error: unknown): boolean {
  return error instanceof ApiError && error.transient;
}

export class HttpEvalClient implements EvalApiClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpEvalClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? 60_000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private async requestJson<T>(
    options: JsonRequestOptions,
  ): Promise<T> {
    const url = `${this.baseUrl}${options.path}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...options.headers,
    };
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }

    let body: string | FormData | undefined;
    if (options.form) {
      body = options.form;
    } else if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: options.method,
        headers,
        body,
        signal: controller.signal,
      });
    } catch (error) {
      if (isAbortError(error)) {
        throw new ApiError(
          `${options.method} ${options.path} timed out after ${options.timeoutMs}ms`,
          { code: "TIMEOUT", transient: true, cause: error },
        );
      }
      throw new ApiError(
        `${options.method} ${options.path} network error: ${errorMessage(error)}`,
        { code: "NETWORK_ERROR", transient: true, cause: error },
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let parsed: unknown = null;
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!response.ok) {
      const serverMessage =
        pickServerMessage(parsed) ?? response.statusText ?? "request failed";
      const bodyRecord = isRecord(parsed) ? parsed : null;
      const code =
        bodyRecord && typeof bodyRecord.code === "string" ? bodyRecord.code : null;
      const details = bodyRecord ? bodyRecord.details : undefined;
      throw new ApiError(
        `${options.method} ${options.path} failed (HTTP ${response.status}): ${serverMessage}`,
        {
          status: response.status,
          code,
          details,
          body: parsed,
          transient: response.status === 429 || response.status >= 500,
        },
      );
    }

    return parsed as T;
  }

  async signup(
    input: { name: string; email: string; password: string },
    meta?: RequestMeta,
  ): Promise<{ email?: string; message?: string }> {
    const result = await this.requestJson<{ email?: string; message?: string }>({
      method: "POST",
      path: "/api/signup",
      body: input,
      headers: meta?.correlationId
        ? { "X-Correlation-Id": meta.correlationId }
        : undefined,
      timeoutMs: this.timeoutMs,
    });
    return result ?? {};
  }

  async verifyOtp(input: {
    email: string;
    otp: string;
  }): Promise<AuthTokenResponse> {
    const result = await this.requestJson<AuthTokenResponse>({
      method: "POST",
      path: "/api/verify-otp",
      body: input,
      timeoutMs: this.timeoutMs,
    });
    if (!result || typeof result.token !== "string" || !result.token) {
      throw new ApiError("POST /api/verify-otp response did not include a token", {
        status: 200,
        code: "INVALID_RESPONSE",
        transient: false,
        body: result,
      });
    }
    return result;
  }

  async login(input: {
    email: string;
    password: string;
  }): Promise<AuthTokenResponse> {
    const result = await this.requestJson<AuthTokenResponse>({
      method: "POST",
      path: "/api/login",
      body: input,
      timeoutMs: this.timeoutMs,
    });
    if (!result || typeof result.token !== "string" || !result.token) {
      throw new ApiError("POST /api/login response did not include a token", {
        status: 200,
        code: "INVALID_RESPONSE",
        transient: false,
        body: result,
      });
    }
    return result;
  }

  async listModels(token: string): Promise<ModelSummary[]> {
    const result = await this.requestJson<{ models?: unknown }>({
      method: "GET",
      path: "/api/models",
      token,
      timeoutMs: this.timeoutMs,
    });
    if (!result || !Array.isArray(result.models)) {
      throw new ApiError("GET /api/models response did not include a models array", {
        status: 200,
        code: "INVALID_RESPONSE",
        transient: false,
        body: result,
      });
    }
    return (result.models as ModelSummary[]).filter(
      (model) => model && model.visible !== false,
    );
  }

  async uploadReference(
    token: string,
    input: UploadReferenceInput,
    meta?: RequestMeta,
  ): Promise<UploadReferenceResponse> {
    const form = new FormData();
    const blob = new Blob([new Uint8Array(input.buffer)], {
      type: input.contentType,
    });
    form.append("image", blob, input.filename);
    const result = await this.requestJson<UploadReferenceResponse>({
      method: "POST",
      path: "/api/uploads/reference",
      token,
      form,
      headers: meta?.correlationId
        ? { "X-Correlation-Id": meta.correlationId }
        : undefined,
      timeoutMs: this.timeoutMs,
    });
    if (!result || typeof result.url !== "string" || !result.url) {
      throw new ApiError(
        "POST /api/uploads/reference response did not include a URL",
        {
          status: 200,
          code: "INVALID_RESPONSE",
          transient: false,
          body: result,
        },
      );
    }
    return result;
  }

  async generate(
    token: string,
    payload: GenerateRequestPayload,
    meta: GenerateRequestMeta,
  ): Promise<GenerateApiResponse> {
    const result = await this.requestJson<GenerateApiResponse>({
      method: "POST",
      path: "/api/generate",
      token,
      body: payload,
      headers: {
        "Idempotency-Key": meta.idempotencyKey,
        "X-Correlation-Id": meta.correlationId,
      },
      timeoutMs: this.timeoutMs,
    });
    if (!result || !isRecord(result.job) || typeof result.job.id !== "string") {
      throw new ApiError(
        "POST /api/generate response did not include a job id",
        {
          status: 200,
          code: "INVALID_RESPONSE",
          transient: false,
          body: result,
        },
      );
    }
    return result;
  }

  async getJob(
    token: string,
    jobId: string,
    meta?: RequestMeta,
  ): Promise<JobPollResponse> {
    const result = await this.requestJson<JobPollResponse>({
      method: "GET",
      path: `/api/jobs/${encodeURIComponent(jobId)}`,
      token,
      headers: meta?.correlationId
        ? { "X-Correlation-Id": meta.correlationId }
        : undefined,
      timeoutMs: this.timeoutMs,
    });
    if (
      !result ||
      !isRecord(result.job) ||
      typeof result.job.status !== "string"
    ) {
      throw new ApiError(
        `GET /api/jobs/${jobId} response did not include a job status`,
        {
          status: 200,
          code: "INVALID_RESPONSE",
          transient: false,
          body: result,
        },
      );
    }
    return result;
  }

  async getWallet(token: string): Promise<WalletSummary> {
    const result = await this.requestJson<WalletSummary>({
      method: "GET",
      path: "/api/wallet",
      token,
      timeoutMs: this.timeoutMs,
    });
    if (
      !result ||
      typeof result.balanceCoins !== "number" ||
      typeof result.reservedCoins !== "number"
    ) {
      throw new ApiError("GET /api/wallet response was malformed", {
        status: 200,
        code: "INVALID_RESPONSE",
        transient: false,
        body: result,
      });
    }
    return result;
  }

  async getQuote(
    token: string,
    kind: "generation" | "prompt_enhance",
  ): Promise<QuoteResult> {
    const result = await this.requestJson<QuoteResult>({
      method: "POST",
      path: "/api/wallet/quote",
      token,
      body: { kind },
      timeoutMs: this.timeoutMs,
    });
    if (!result || typeof result.coinCost !== "number") {
      throw new ApiError("POST /api/wallet/quote response was malformed", {
        status: 200,
        code: "INVALID_RESPONSE",
        transient: false,
        body: result,
      });
    }
    return result;
  }

  async downloadImage(
    url: string,
    _meta?: RequestMeta,
  ): Promise<ImageDownload> {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.downloadTimeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: { Accept: "image/*,*/*;q=0.8" },
        signal: controller.signal,
      });
      const contentType = response.headers.get("content-type");
      if (!response.ok) {
        let detail = response.statusText;
        try {
          const text = await response.text();
          if (text.trim()) detail = text.trim().slice(0, 300);
        } catch {
          // Ignore body read failures on error responses.
        }
        return {
          attempted: true,
          ok: false,
          status: response.status,
          contentType,
          bytes: null,
          buffer: null,
          error: `HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
          durationMs: Date.now() - started,
          finalUrl: response.url || url,
        };
      }
      const arrayBuffer = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      return {
        attempted: true,
        ok: true,
        status: response.status,
        contentType,
        bytes: buffer.length,
        buffer,
        error: null,
        durationMs: Date.now() - started,
        finalUrl: response.url || url,
      };
    } catch (error) {
      return {
        attempted: true,
        ok: false,
        status: null,
        contentType: null,
        bytes: null,
        buffer: null,
        error: isAbortError(error)
          ? `download timed out after ${this.downloadTimeoutMs}ms`
          : `download failed: ${errorMessage(error)}`,
        durationMs: Date.now() - started,
        finalUrl: null,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Generic JSON request helper retained for callers that need the raw
 * gateway response in tests or extensions.
 */
export async function requestGatewayJson<T>(params: {
  fetchImpl: typeof fetch;
  url: string;
  method: "GET" | "POST" | "PATCH";
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs: number;
}): Promise<{ status: number; body: T; contentType: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);
  try {
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...params.headers,
    };
    if (params.token) headers.Authorization = `Bearer ${params.token}`;
    let body: string | undefined;
    if (params.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(params.body);
    }
    const response = await params.fetchImpl(params.url, {
      method: params.method,
      headers,
      body,
      signal: controller.signal,
    });
    const contentType = response.headers.get("content-type");
    const text = await response.text();
    let parsed: unknown = text;
    if (text.trim()) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    } else {
      parsed = null;
    }
    return {
      status: response.status,
      body: parsed as T,
      contentType,
    };
  } finally {
    clearTimeout(timer);
  }
}
