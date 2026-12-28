import { describe, expect, it, vi } from "vitest";
import {
  ApiError,
  HttpEvalClient,
  isTransientApiError,
  requestGatewayJson,
} from "./api-client.js";
import { makePng } from "./test/helpers.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function headerRecord(init: RequestInit | undefined): Record<string, string> {
  const headers = init?.headers;
  if (!headers) return {};
  if (headers instanceof Headers) return Object.fromEntries(headers.entries());
  if (Array.isArray(headers)) return Object.fromEntries(headers);
  return { ...(headers as Record<string, string>) };
}

describe("ApiError", () => {
  it("marks 429 and 5xx as transient by default", () => {
    expect(isTransientApiError(new ApiError("rate limited", { status: 429 }))).toBe(true);
    expect(isTransientApiError(new ApiError("server", { status: 503 }))).toBe(true);
    expect(isTransientApiError(new ApiError("bad", { status: 400 }))).toBe(false);
    expect(isTransientApiError(new ApiError("network", { transient: true }))).toBe(true);
    expect(isTransientApiError(new Error("other"))).toBe(false);
  });
});

describe("HttpEvalClient JSON requests", () => {
  it("sends JSON bodies with auth and parses responses", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return jsonResponse({ models: [] });
    }) as typeof fetch;
    const client = new HttpEvalClient({
      baseUrl: "http://gateway.test/",
      fetchImpl,
      timeoutMs: 1000,
    });
    await expect(client.listModels("tok")).resolves.toEqual([]);
    expect(calls[0]?.url).toBe("http://gateway.test/api/models");
    const headers = headerRecord(calls[0]?.init);
    expect(headers.Authorization).toBe("Bearer tok");
    expect(headers.Accept).toBe("application/json");
  });

  it("sends login and verify-otp payloads and validates tokens", async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    const responses = [
      jsonResponse({ token: "login-token", user: { id: "u1", name: "Login" } }),
      jsonResponse({ token: "verify-token", user: { id: "u2" } }),
      jsonResponse({ user: { id: "u3" } }),
      jsonResponse({}),
    ];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(url),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
      });
      return responses.shift()!;
    }) as typeof fetch;
    const client = new HttpEvalClient({ baseUrl: "http://gateway.test", fetchImpl });

    const login = await client.login({ email: "a@b.c", password: "pw" });
    expect(login.token).toBe("login-token");
    expect(requests[0]).toEqual({
      url: "http://gateway.test/api/login",
      body: { email: "a@b.c", password: "pw" },
    });

    await expect(client.verifyOtp({ email: "a@b.c", otp: "123456" })).resolves.toMatchObject({
      token: "verify-token",
    });
    expect(requests[1]?.url).toBe("http://gateway.test/api/verify-otp");

    await expect(client.login({ email: "a@b.c", password: "pw" })).rejects.toMatchObject({
      name: "ApiError",
      code: "INVALID_RESPONSE",
      transient: false,
    });
    await expect(client.verifyOtp({ email: "a@b.c", otp: "1" })).rejects.toThrow(
      /did not include a token/,
    );
  });

  it("filters hidden models and validates malformed catalog responses", async () => {
    let responseBody: unknown = {
      models: [
        { id: "m1", provider: "gemini", providerModelId: "p1", title: "One", supportedAspectRatios: [], supportedResolutions: [] },
        { id: "m2", provider: "gemini", providerModelId: "p2", title: "Two", supportedAspectRatios: [], supportedResolutions: [], visible: false },
        { id: "m3", provider: "gemini", providerModelId: "p3", title: "Three", supportedAspectRatios: [], supportedResolutions: [], visible: true },
      ],
    };
    const client = new HttpEvalClient({
      baseUrl: "http://gateway.test",
      fetchImpl: (async () => jsonResponse(responseBody)) as typeof fetch,
    });
    const models = await client.listModels("tok");
    expect(models.map((model) => model.id)).toEqual(["m1", "m3"]);

    responseBody = { models: "nope" };
    await expect(client.listModels("tok")).rejects.toThrow(/models array/);
  });

  it("sends generate requests with idempotency and correlation headers", async () => {
    let captured: { url: string; init: RequestInit | undefined } | null = null;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      captured = { url: String(url), init };
      return jsonResponse({
        session: { id: "s1" },
        job: { id: "j1", status: "reserved" },
      });
    }) as typeof fetch;
    const client = new HttpEvalClient({ baseUrl: "http://gateway.test", fetchImpl });
    const payload = {
      originalPrompt: "prompt",
      modelId: "m1",
      requiredAspectRatio: "16:9",
      requiredResolution: "1K",
      preferences: {},
    };
    const result = await client.generate("tok", payload, {
      idempotencyKey: "idem-1",
      correlationId: "corr-1",
    });
    expect(result.job.id).toBe("j1");
    expect(captured?.url).toBe("http://gateway.test/api/generate");
    const headers = headerRecord(captured?.init);
    expect(headers.Authorization).toBe("Bearer tok");
    expect(headers["Idempotency-Key"]).toBe("idem-1");
    expect(headers["X-Correlation-Id"]).toBe("corr-1");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(String(captured?.init?.body))).toEqual(payload);
  });

  it("rejects malformed successful responses", async () => {
    const responses = [
      jsonResponse({ job: {} }),
      jsonResponse({ job: {} }),
      jsonResponse({ balanceCoins: 1 }),
      jsonResponse({}),
      jsonResponse({ content: [] }, 200),
    ];
    const client = new HttpEvalClient({
      baseUrl: "http://gateway.test",
      fetchImpl: (async () => responses.shift()!) as typeof fetch,
    });
    await expect(
      client.generate("t", {
        originalPrompt: "p",
        modelId: "m",
        requiredAspectRatio: "16:9",
        requiredResolution: "1K",
        preferences: {},
      }, { idempotencyKey: "i", correlationId: "c" }),
    ).rejects.toThrow(/did not include a job id/);
    await expect(client.getJob("t", "j1")).rejects.toThrow(/did not include a job status/);
    await expect(client.getWallet("t")).rejects.toThrow(/wallet response was malformed/);
    await expect(client.getQuote("t", "generation")).rejects.toThrow(
      /quote response was malformed/,
    );

    class EmptyBody extends Response {
      override async text(): Promise<string> {
        return "";
      }
    }
    const emptyClient = new HttpEvalClient({
      baseUrl: "http://gateway.test",
      fetchImpl: (async () =>
        new EmptyBody(null, { status: 200 })) as typeof fetch,
    });
    await expect(
      emptyClient.signup({ name: "N", email: "e@x.y", password: "pw" }, { correlationId: "c" }),
    ).resolves.toEqual({});
    void responses;
  });

  it("encodes job ids and forwards correlation ids to polls", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    const client = new HttpEvalClient({
      baseUrl: "http://gateway.test",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(url);
        capturedHeaders = headerRecord(init);
        return jsonResponse({
          job: { id: "job id/1", status: "processing" },
          message: null,
        });
      }) as typeof fetch,
    });
    const poll = await client.getJob("tok", "job id/1", { correlationId: "corr-9" });
    expect(poll.job.status).toBe("processing");
    expect(capturedUrl).toBe("http://gateway.test/api/jobs/job%20id%2F1");
    expect(capturedHeaders["X-Correlation-Id"]).toBe("corr-9");
  });

  it("maps HTTP errors with status, code, details, and transient flags", async () => {
    const client = new HttpEvalClient({
      baseUrl: "http://gateway.test",
      fetchImpl: (async () =>
        jsonResponse(
          { error: "Rate limited", code: "RATE_LIMIT", details: { retryAfter: 1 } },
          429,
        )) as typeof fetch,
    });
    await expect(client.getWallet("tok")).rejects.toMatchObject({
      name: "ApiError",
      status: 429,
      code: "RATE_LIMIT",
      details: { retryAfter: 1 },
      transient: true,
      message: "GET /api/wallet failed (HTTP 429): Rate limited",
    });

    const nonTransient = new HttpEvalClient({
      baseUrl: "http://gateway.test",
      fetchImpl: (async () =>
        jsonResponse({ message: "Not found" }, 404)) as typeof fetch,
    });
    await expect(nonTransient.getQuote("tok", "generation")).rejects.toMatchObject({
      status: 404,
      code: null,
      transient: false,
    });
  });

  it("wraps network errors and request timeouts as transient ApiErrors", async () => {
    const offline = new HttpEvalClient({
      baseUrl: "http://gateway.test",
      fetchImpl: (async () => {
        throw new Error("connection refused");
      }) as typeof fetch,
    });
    await expect(offline.listModels("t")).rejects.toMatchObject({
      code: "NETWORK_ERROR",
      transient: true,
    });

    const timeoutClient = new HttpEvalClient({
      baseUrl: "http://gateway.test",
      timeoutMs: 5,
      fetchImpl: ((_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        })) as typeof fetch,
    });
    await expect(timeoutClient.listModels("t")).rejects.toMatchObject({
      code: "TIMEOUT",
      transient: true,
    });
  });

  it("uploads reference fixtures as multipart form data", async () => {
    let capturedInit: RequestInit | undefined;
    let formValue: FormData | null = null;
    const client = new HttpEvalClient({
      baseUrl: "http://gateway.test",
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        capturedInit = init;
        formValue = init?.body instanceof FormData ? init.body : null;
        return jsonResponse({ url: "https://cdn.example/ref.png", size: 64 });
      }) as typeof fetch,
    });
    const buffer = makePng(64, 64);
    const uploaded = await client.uploadReference(
      "tok",
      { buffer, filename: "ref.png", contentType: "image/png" },
      { correlationId: "corr-upload" },
    );
    expect(uploaded.url).toBe("https://cdn.example/ref.png");
    const headers = headerRecord(capturedInit);
    expect(headers.Authorization).toBe("Bearer tok");
    expect(headers["X-Correlation-Id"]).toBe("corr-upload");
    expect(headers["Content-Type"]).toBeUndefined();
    expect(formValue).toBeInstanceOf(FormData);
    const file = formValue!.get("image");
    expect(file).toBeInstanceOf(Blob);
    expect((file as File).name).toBe("ref.png");
    expect((file as Blob).type).toBe("image/png");
    expect((file as Blob).size).toBe(buffer.length);

    const bad = new HttpEvalClient({
      baseUrl: "http://gateway.test",
      fetchImpl: (async () => jsonResponse({ size: 10 })) as typeof fetch,
    });
    await expect(
      bad.uploadReference("tok", { buffer, filename: "ref.png", contentType: "image/png" }),
    ).rejects.toThrow(/did not include a URL/);
  });
});

describe("HttpEvalClient downloadImage", () => {
  it("downloads image bytes without forwarding gateway auth", async () => {
    const png = makePng(320, 180);
    let capturedInit: RequestInit | undefined;
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedInit = init;
      return new Response(new Uint8Array(png), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    }) as typeof fetch;
    const client = new HttpEvalClient({ baseUrl: "http://gateway.test", fetchImpl });
    const download = await client.downloadImage("https://s3.example/object.png");
    expect(download).toMatchObject({
      attempted: true,
      ok: true,
      status: 200,
      contentType: "image/png",
      bytes: png.length,
      error: null,
      finalUrl: "https://s3.example/object.png",
    });
    expect(download.buffer?.equals(png)).toBe(true);
    expect(headerRecord(capturedInit).Authorization).toBeUndefined();
    expect(capturedInit?.method).toBe("GET");
  });

  it("returns structured failure details for HTTP errors and network failures", async () => {
    const httpErrorClient = new HttpEvalClient({
      baseUrl: "http://gateway.test",
      fetchImpl: (async () =>
        new Response("AccessDenied", {
          status: 403,
          statusText: "Forbidden",
        })) as typeof fetch,
    });
    const httpFailure = await httpErrorClient.downloadImage("https://s3.example/x");
    expect(httpFailure).toMatchObject({
      attempted: true,
      ok: false,
      status: 403,
      bytes: null,
      buffer: null,
      error: "HTTP 403: AccessDenied",
    });

    const networkClient = new HttpEvalClient({
      baseUrl: "http://gateway.test",
      fetchImpl: (async () => {
        throw new Error("socket hang up");
      }) as typeof fetch,
    });
    const networkFailure = await networkClient.downloadImage("https://s3.example/x");
    expect(networkFailure).toMatchObject({
      attempted: true,
      ok: false,
      status: null,
      error: "download failed: socket hang up",
      finalUrl: null,
    });
  });
});

describe("requestGatewayJson", () => {
  it("returns status, parsed body, and content type", async () => {
    const result = await requestGatewayJson<{ ok: boolean }>({
      fetchImpl: (async () =>
        jsonResponse({ ok: true }, 201)) as typeof fetch,
      url: "http://gateway.test/api/test",
      method: "POST",
      token: "tok",
      body: { hello: "world" },
      headers: { "X-Custom": "1" },
      timeoutMs: 1000,
    });
    expect(result).toEqual({
      status: 201,
      body: { ok: true },
      contentType: "application/json",
    });
  });
});
