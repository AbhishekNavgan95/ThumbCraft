import type {
  DecodedImage,
  EvalCase,
  ImageDownload,
  ValidationCheck,
} from "./types.js";

export interface ValidationSubject {
  caseDef: EvalCase;
  job: { status: string; error?: string | null } | null;
  message: { status: string; imageUrl?: string | null } | null;
  imageUrl: string | null;
  download: ImageDownload | null;
  decoded: DecodedImage | null;
  latencyMs: number | null;
}

export function parseAspectRatio(value: string): number {
  const match = /^([1-9]\d*):([1-9]\d*)$/.exec(value.trim());
  if (!match) {
    throw new Error(`Invalid aspect ratio: ${value}`);
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || height <= 0) {
    throw new Error(`Invalid aspect ratio: ${value}`);
  }
  return width / height;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function validationSkippedForImageUrl(
  rules: EvalCase["validation"],
  imageUrl: string | null,
): boolean {
  return !rules.requireImageUrl && !imageUrl;
}

export function validateCaseOutput(subject: ValidationSubject): ValidationCheck[] {
  const { caseDef, job, message, imageUrl, download, decoded, latencyMs } = subject;
  const rules = caseDef.validation;
  const checks: ValidationCheck[] = [];
  const skipImageChecks = validationSkippedForImageUrl(rules, imageUrl);

  // 1. Completion status -----------------------------------------------------
  const jobPass = job?.status === rules.expectedJobStatus;
  const messagePass = message?.status === rules.expectedMessageStatus;
  checks.push({
    id: "completion_status",
    label: "Completion status",
    pass: Boolean(jobPass && messagePass),
    expected: `job=${rules.expectedJobStatus}, message=${rules.expectedMessageStatus}`,
    actual: `job=${job?.status ?? "missing"}, message=${message?.status ?? "missing"}`,
    detail: `job=${job?.status ?? "missing"}, message=${message?.status ?? "missing"} (expected job=${rules.expectedJobStatus}, message=${rules.expectedMessageStatus})${
      job?.error ? `; job error: ${job.error}` : ""
    }`,
  });

  // 2. Image URL -------------------------------------------------------------
  if (!rules.requireImageUrl) {
    if (imageUrl && !isHttpUrl(imageUrl)) {
      checks.push({
        id: "image_url",
        label: "Image URL present",
        pass: false,
        expected: "http(s) image URL or no image",
        actual: imageUrl,
        detail: `image URL is not a valid http(s) URL: ${imageUrl}`,
      });
    } else {
      checks.push({
        id: "image_url",
        label: "Image URL present",
        pass: true,
        expected: "not required",
        actual: imageUrl,
        detail: imageUrl
          ? `not required, but received ${imageUrl}`
          : "not required and no image URL returned",
      });
    }
  } else if (!imageUrl) {
    checks.push({
      id: "image_url",
      label: "Image URL present",
      pass: false,
      expected: "http(s) image URL",
      actual: null,
      detail: "no image URL in the job message",
    });
  } else if (!isHttpUrl(imageUrl)) {
    checks.push({
      id: "image_url",
      label: "Image URL present",
      pass: false,
      expected: "http(s) image URL",
      actual: imageUrl,
      detail: `image URL is not a valid http(s) URL: ${imageUrl}`,
    });
  } else {
    checks.push({
      id: "image_url",
      label: "Image URL present",
      pass: true,
      expected: "http(s) image URL",
      actual: imageUrl,
      detail: imageUrl,
    });
  }

  // 3. Image download --------------------------------------------------------
  if (skipImageChecks) {
    checks.push({
      id: "image_download",
      label: "Image downloaded",
      pass: true,
      detail: "skipped: image URL not required",
    });
  } else if (!download || !download.attempted) {
    checks.push({
      id: "image_download",
      label: "Image downloaded",
      pass: false,
      detail: "download not attempted because no valid image URL was available",
    });
  } else {
    const detail = download.ok
      ? `HTTP ${download.status ?? "?"} in ${download.durationMs}ms${
          download.contentType ? `, content-type=${download.contentType}` : ""
        }`
      : `download failed${download.status ? ` (HTTP ${download.status})` : ""}: ${
          download.error ?? "unknown error"
        }`;
    checks.push({
      id: "image_download",
      label: "Image downloaded",
      pass: download.ok,
      expected: "HTTP 2xx",
      actual: download.status,
      detail,
    });
  }

  // 4. Valid non-empty bytes -------------------------------------------------
  const buffer = download?.buffer ?? null;
  if (skipImageChecks) {
    checks.push({
      id: "image_bytes",
      label: "Image bytes present",
      pass: true,
      detail: "skipped: image URL not required",
    });
  } else if (!download?.ok || !buffer || buffer.length === 0) {
    checks.push({
      id: "image_bytes",
      label: "Image bytes present",
      pass: false,
      expected: "> 0 bytes",
      actual: buffer?.length ?? 0,
      detail: buffer ? `received ${buffer.length} bytes` : "no image bytes received",
    });
  } else {
    checks.push({
      id: "image_bytes",
      label: "Image bytes present",
      pass: true,
      expected: "> 0 bytes",
      actual: buffer.length,
      detail: `${buffer.length} bytes`,
    });
  }

  // 5. Minimum file size -----------------------------------------------------
  if (skipImageChecks) {
    checks.push({
      id: "min_file_size",
      label: "Minimum file size",
      pass: true,
      detail: "skipped: image URL not required",
    });
  } else {
    const bytes = download?.ok && buffer ? buffer.length : null;
    const pass = bytes !== null && bytes >= rules.minBytes;
    checks.push({
      id: "min_file_size",
      label: "Minimum file size",
      pass,
      expected: `>= ${rules.minBytes} bytes`,
      actual: bytes,
      detail:
        bytes === null
          ? `no image bytes to compare against minimum ${rules.minBytes} bytes`
          : `${bytes} bytes ${pass ? ">=" : "<"} ${rules.minBytes} bytes`,
    });
  }

  // 6. Decodable image format ------------------------------------------------
  if (skipImageChecks) {
    checks.push({
      id: "image_format",
      label: "Decodable image format",
      pass: true,
      detail: "skipped: image URL not required",
    });
  } else if (!rules.requireDecodableImage) {
    checks.push({
      id: "image_format",
      label: "Decodable image format",
      pass: true,
      detail: decoded
        ? `not required, decoded as ${decoded.format}`
        : "not required",
    });
  } else if (!decoded) {
    checks.push({
      id: "image_format",
      label: "Decodable image format",
      pass: false,
      expected: rules.allowedFormats
        ? rules.allowedFormats.join(" | ")
        : "PNG | JPEG | WebP | GIF",
      actual: null,
      detail:
        "could not decode image container (expected PNG, JPEG, WebP, or GIF)",
    });
  } else if (
    rules.allowedFormats &&
    !rules.allowedFormats.includes(decoded.format)
  ) {
    checks.push({
      id: "image_format",
      label: "Decodable image format",
      pass: false,
      expected: rules.allowedFormats.join(" | "),
      actual: decoded.format,
      detail: `decoded ${decoded.format}, allowed: ${rules.allowedFormats.join(", ")}`,
    });
  } else {
    checks.push({
      id: "image_format",
      label: "Decodable image format",
      pass: true,
      expected: rules.allowedFormats
        ? rules.allowedFormats.join(" | ")
        : "PNG | JPEG | WebP | GIF",
      actual: decoded.format,
      detail: `decoded ${decoded.format} (${decoded.mimeType})`,
    });
  }

  // 7. Dimensions ------------------------------------------------------------
  if (skipImageChecks) {
    checks.push({
      id: "dimensions",
      label: "Image dimensions",
      pass: true,
      detail: "skipped: image URL not required",
    });
  } else if (!decoded) {
    checks.push({
      id: "dimensions",
      label: "Image dimensions",
      pass: false,
      detail: "could not read image dimensions",
    });
  } else {
    const widthPass =
      rules.minWidth === undefined || decoded.width >= rules.minWidth;
    const heightPass =
      rules.minHeight === undefined || decoded.height >= rules.minHeight;
    const minimums: string[] = [];
    if (rules.minWidth !== undefined) minimums.push(`width >= ${rules.minWidth}`);
    if (rules.minHeight !== undefined) {
      minimums.push(`height >= ${rules.minHeight}`);
    }
    checks.push({
      id: "dimensions",
      label: "Image dimensions",
      pass: widthPass && heightPass,
      expected: minimums.length > 0 ? minimums.join(", ") : "readable dimensions",
      actual: `${decoded.width}x${decoded.height}`,
      detail: `${decoded.width}x${decoded.height}${
        minimums.length > 0 ? ` (required ${minimums.join(", ")})` : ""
      }`,
    });
  }

  // 8. Aspect ratio ----------------------------------------------------------
  if (skipImageChecks) {
    checks.push({
      id: "aspect_ratio",
      label: "Aspect ratio",
      pass: true,
      detail: "skipped: image URL not required",
    });
  } else if (!decoded) {
    checks.push({
      id: "aspect_ratio",
      label: "Aspect ratio",
      pass: false,
      expected: `${caseDef.aspectRatio} (+/- ${rules.aspectRatioTolerance})`,
      detail: "could not read image dimensions",
    });
  } else {
    try {
      const expected = parseAspectRatio(caseDef.aspectRatio);
      const actual = decoded.width / decoded.height;
      const difference = Math.abs(actual - expected);
      const pass = difference <= rules.aspectRatioTolerance + 1e-9;
      checks.push({
        id: "aspect_ratio",
        label: "Aspect ratio",
        pass,
        expected: `${caseDef.aspectRatio} (${expected.toFixed(4)}) +/- ${rules.aspectRatioTolerance}`,
        actual: `${decoded.width}x${decoded.height} (${actual.toFixed(4)})`,
        detail: `${decoded.width}x${decoded.height} ratio=${actual.toFixed(4)}, expected ${caseDef.aspectRatio} (${expected.toFixed(4)}), diff=${difference.toFixed(4)}, tolerance=${rules.aspectRatioTolerance}`,
      });
    } catch (error) {
      checks.push({
        id: "aspect_ratio",
        label: "Aspect ratio",
        pass: false,
        expected: caseDef.aspectRatio,
        detail:
          error instanceof Error ? error.message : "invalid expected aspect ratio",
      });
    }
  }

  // 9. Latency ---------------------------------------------------------------
  if (latencyMs === null) {
    checks.push({
      id: "latency",
      label: "Generation latency",
      pass: false,
      expected:
        rules.maxLatencyMs === undefined
          ? "measured latency"
          : `<= ${rules.maxLatencyMs}ms`,
      actual: null,
      detail: "latency was not measured because no terminal job status was observed",
    });
  } else if (rules.maxLatencyMs !== undefined && latencyMs > rules.maxLatencyMs) {
    checks.push({
      id: "latency",
      label: "Generation latency",
      pass: false,
      expected: `<= ${rules.maxLatencyMs}ms`,
      actual: `${latencyMs}ms`,
      detail: `${latencyMs}ms exceeded maximum ${rules.maxLatencyMs}ms`,
    });
  } else {
    checks.push({
      id: "latency",
      label: "Generation latency",
      pass: true,
      expected:
        rules.maxLatencyMs === undefined
          ? "measured latency"
          : `<= ${rules.maxLatencyMs}ms`,
      actual: `${latencyMs}ms`,
      detail:
        rules.maxLatencyMs === undefined
          ? `${latencyMs}ms (no maximum configured)`
          : `${latencyMs}ms <= ${rules.maxLatencyMs}ms`,
    });
  }

  return checks;
}

export function validationFailureReasons(checks: ValidationCheck[]): string[] {
  return checks
    .filter((check) => !check.pass)
    .map((check) => `${check.id}: ${check.detail}`);
}
