import { describe, expect, it } from "vitest";
import type {
  CaseValidationRules,
  DecodedImage,
  EvalCase,
  ImageDownload,
  ValidationCheck,
} from "./types.js";
import {
  parseAspectRatio,
  validateCaseOutput,
  validationFailureReasons,
} from "./validators.js";

const defaultRules: CaseValidationRules = {
  expectedJobStatus: "captured",
  expectedMessageStatus: "completed",
  requireImageUrl: true,
  minBytes: 1000,
  requireDecodableImage: true,
  minWidth: 512,
  minHeight: 512,
  aspectRatioTolerance: 0.08,
  maxLatencyMs: 10_000,
};

function makeCase(overrides: Partial<EvalCase> = {}): EvalCase {
  return {
    id: "sample-case",
    category: "sample-category",
    prompt: "Sample prompt",
    preferences: {},
    model: { providerModelId: "gemini-test" },
    aspectRatio: "16:9",
    resolution: "1K",
    validation: { ...defaultRules },
    ...overrides,
  };
}

function makeDownload(overrides: Partial<ImageDownload> = {}): ImageDownload {
  return {
    attempted: true,
    ok: true,
    status: 200,
    contentType: "image/png",
    bytes: 2048,
    buffer: Buffer.alloc(2048, 7),
    error: null,
    durationMs: 25,
    finalUrl: "https://cdn.example/image.png",
    ...overrides,
  };
}

const decoded169: DecodedImage = {
  format: "png",
  mimeType: "image/png",
  width: 1024,
  height: 576,
};

function validate(overrides: {
  caseOverrides?: Partial<EvalCase>;
  rules?: Partial<CaseValidationRules>;
  job?: { status: string; error?: string | null } | null;
  message?: { status: string; imageUrl?: string | null } | null;
  imageUrl?: string | null;
  download?: ImageDownload | null;
  decoded?: DecodedImage | null;
  latencyMs?: number | null;
} = {}): ValidationCheck[] {
  const caseDef = makeCase({
    ...overrides.caseOverrides,
    validation: { ...defaultRules, ...overrides.rules },
  });
  const imageUrl =
    overrides.imageUrl !== undefined
      ? overrides.imageUrl
      : "https://cdn.example/image.png";
  return validateCaseOutput({
    caseDef,
    job: overrides.job !== undefined ? overrides.job : { status: "captured" },
    message:
      overrides.message !== undefined
        ? overrides.message
        : { status: "completed", imageUrl },
    imageUrl,
    download: overrides.download !== undefined ? overrides.download : makeDownload(),
    decoded: overrides.decoded !== undefined ? overrides.decoded : decoded169,
    latencyMs: overrides.latencyMs !== undefined ? overrides.latencyMs : 2500,
  });
}

function check(checks: ValidationCheck[], id: string): ValidationCheck {
  const found = checks.find((item) => item.id === id);
  if (!found) throw new Error(`Missing check ${id}`);
  return found;
}

describe("parseAspectRatio", () => {
  it("parses width:height ratios", () => {
    expect(parseAspectRatio("16:9")).toBeCloseTo(16 / 9, 10);
    expect(parseAspectRatio("1:1")).toBe(1);
    expect(parseAspectRatio("9:16")).toBeCloseTo(9 / 16, 10);
  });

  it("rejects malformed ratios", () => {
    for (const value of ["", "16", "0:1", "16:0", "-1:1", "abc", "16/9"]) {
      expect(() => parseAspectRatio(value)).toThrow(/Invalid aspect ratio/);
    }
  });
});

describe("validateCaseOutput", () => {
  it("passes all nine checks for a valid captured output", () => {
    const checks = validate();
    expect(checks.map((item) => item.id)).toEqual([
      "completion_status",
      "image_url",
      "image_download",
      "image_bytes",
      "min_file_size",
      "image_format",
      "dimensions",
      "aspect_ratio",
      "latency",
    ]);
    expect(checks.every((item) => item.pass)).toBe(true);
    expect(validationFailureReasons(checks)).toEqual([]);
  });

  it("fails completion status with expected and actual statuses", () => {
    const checks = validate({
      job: { status: "failed", error: "model error" },
      message: { status: "failed", imageUrl: null },
      imageUrl: null,
      download: null,
      decoded: null,
    });
    const completion = check(checks, "completion_status");
    expect(completion.pass).toBe(false);
    expect(completion.detail).toContain("job error: model error");
    expect(completion.detail).toContain("expected job=captured, message=completed");
  });

  it("fails when job status matches but message status does not", () => {
    const checks = validate({
      job: { status: "captured" },
      message: { status: "processing", imageUrl: null },
    });
    expect(check(checks, "completion_status").pass).toBe(false);
  });

  it("fails missing and non-http image URLs", () => {
    const missing = validate({
      imageUrl: null,
      download: null,
      decoded: null,
    });
    expect(check(missing, "image_url").pass).toBe(false);
    expect(check(missing, "image_url").detail).toBe(
      "no image URL in the job message",
    );
    expect(check(missing, "image_download").pass).toBe(false);
    expect(check(missing, "image_bytes").pass).toBe(false);
    expect(check(missing, "min_file_size").pass).toBe(false);
    expect(check(missing, "image_format").pass).toBe(false);
    expect(check(missing, "dimensions").pass).toBe(false);
    expect(check(missing, "aspect_ratio").pass).toBe(false);

    const invalid = validate({
      imageUrl: "ftp://cdn.example/image.png",
      message: { status: "completed", imageUrl: "ftp://cdn.example/image.png" },
      download: null,
      decoded: null,
    });
    expect(check(invalid, "image_url").pass).toBe(false);
    expect(check(invalid, "image_url").detail).toContain("not a valid http(s) URL");
  });

  it("allows absent image URL when not required and skips dependent image checks", () => {
    const checks = validate({
      rules: { requireImageUrl: false },
      imageUrl: null,
      message: { status: "completed", imageUrl: null },
      download: null,
      decoded: null,
      latencyMs: 500,
    });
    expect(checks.every((item) => item.pass)).toBe(true);
    expect(check(checks, "image_url").detail).toBe(
      "not required and no image URL returned",
    );
    for (const id of [
      "image_download",
      "image_bytes",
      "min_file_size",
      "image_format",
      "dimensions",
      "aspect_ratio",
    ]) {
      expect(check(checks, id).detail).toContain("skipped");
    }
  });

  it("fails an invalid URL when image URL is optional but present", () => {
    const checks = validate({
      rules: { requireImageUrl: false },
      imageUrl: "not-a-url",
      message: { status: "completed", imageUrl: "not-a-url" },
      download: null,
      decoded: null,
    });
    expect(check(checks, "image_url").pass).toBe(false);
    expect(check(checks, "image_download").pass).toBe(false);
  });

  it("fails download checks and reports HTTP error status", () => {
    const checks = validate({
      download: makeDownload({
        ok: false,
        status: 403,
        buffer: null,
        bytes: null,
        error: "HTTP 403: AccessDenied",
      }),
      decoded: null,
    });
    const download = check(checks, "image_download");
    expect(download.pass).toBe(false);
    expect(download.actual).toBe(403);
    expect(download.detail).toContain("HTTP 403: AccessDenied");
    expect(check(checks, "image_bytes").pass).toBe(false);
    expect(check(checks, "min_file_size").pass).toBe(false);
  });

  it("fails empty buffers and undersized files", () => {
    const empty = validate({
      download: makeDownload({ buffer: Buffer.alloc(0), bytes: 0 }),
      decoded: null,
    });
    expect(check(empty, "image_bytes").pass).toBe(false);
    const small = validate({
      download: makeDownload({ buffer: Buffer.alloc(999), bytes: 999 }),
      decoded: decoded169,
    });
    expect(check(small, "image_bytes").pass).toBe(true);
    expect(check(small, "min_file_size").pass).toBe(false);
    expect(check(small, "min_file_size").detail).toContain("999 bytes < 1000 bytes");
  });

  it("requires decodable images and checks allowed formats", () => {
    const undecodable = validate({ decoded: null });
    expect(check(undecodable, "image_format").pass).toBe(false);

    const notRequired = validate({
      rules: { requireDecodableImage: false },
      decoded: null,
    });
    expect(check(notRequired, "image_format").pass).toBe(true);
    expect(check(notRequired, "image_format").detail).toBe("not required");

    const formatMismatch = validate({
      rules: { allowedFormats: ["jpeg", "webp"] },
      decoded: decoded169,
    });
    const format = check(formatMismatch, "image_format");
    expect(format.pass).toBe(false);
    expect(format.detail).toContain("decoded png, allowed: jpeg, webp");
  });

  it("checks minimum width and height independently", () => {
    const tooSmall = validate({
      decoded: { format: "png", mimeType: "image/png", width: 511, height: 600 },
    });
    expect(check(tooSmall, "dimensions").pass).toBe(false);
    expect(check(tooSmall, "dimensions").actual).toBe("511x600");

    const ok = validate({
      decoded: { format: "png", mimeType: "image/png", width: 512, height: 512 },
      latencyMs: 500,
    });
    expect(check(ok, "dimensions").pass).toBe(true);
  });

  it("checks aspect ratio within tolerance including boundary", () => {
    const pass = validate({
      decoded: { format: "png", mimeType: "image/png", width: 1600, height: 900 },
      latencyMs: 500,
    });
    expect(check(pass, "aspect_ratio").pass).toBe(true);

    const squareFor169 = validate({
      decoded: { format: "png", mimeType: "image/png", width: 1024, height: 1024 },
      latencyMs: 500,
    });
    expect(check(squareFor169, "aspect_ratio").pass).toBe(false);

    const boundary = validate({
      caseOverrides: { aspectRatio: "1:1" },
      rules: { aspectRatioTolerance: 0.05 },
      decoded: { format: "png", mimeType: "image/png", width: 1050, height: 1000 },
      latencyMs: 500,
    });
    expect(check(boundary, "aspect_ratio").pass).toBe(true);

    const invalidExpected = validate({
      caseOverrides: { aspectRatio: "bad" },
    });
    expect(check(invalidExpected, "aspect_ratio").pass).toBe(false);
  });

  it("fails latency when unmeasured or over the maximum", () => {
    const missing = validate({ latencyMs: null });
    expect(check(missing, "latency").pass).toBe(false);
    expect(check(missing, "latency").detail).toContain("latency was not measured");

    const slow = validate({ latencyMs: 10_001 });
    expect(check(slow, "latency").pass).toBe(false);
    expect(check(slow, "latency").detail).toContain("exceeded maximum 10000ms");

    const atLimit = validate({ latencyMs: 10_000 });
    expect(check(atLimit, "latency").pass).toBe(true);

    const noMax = validate({
      rules: { maxLatencyMs: undefined },
      latencyMs: 999_999,
    });
    expect(check(noMax, "latency").pass).toBe(true);
    expect(check(noMax, "latency").detail).toContain("no maximum configured");
  });

  it("aggregates only failed checks into failure reasons", () => {
    const checks = validate({
      latencyMs: 20_000,
      decoded: { format: "png", mimeType: "image/png", width: 100, height: 100 },
    });
    const reasons = validationFailureReasons(checks);
    expect(reasons.some((reason) => reason.startsWith("dimensions:"))).toBe(true);
    expect(reasons.some((reason) => reason.startsWith("aspect_ratio:"))).toBe(true);
    expect(reasons.some((reason) => reason.startsWith("latency:"))).toBe(true);
    expect(reasons.some((reason) => reason.startsWith("completion_status:"))).toBe(false);
  });
});
