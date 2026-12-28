import type { PromptFingerprint } from "./prompt-fingerprint.js";

export const IMAGE_FORMATS = ["jpeg", "png", "webp", "gif"] as const;
export type ImageFormat = (typeof IMAGE_FORMATS)[number];

export type EvalLogger = {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
};

// ---------------------------------------------------------------------------
// Manual review
// ---------------------------------------------------------------------------

export type ReviewVerdict = "pass" | "fail";

export const REVIEW_DIMENSION_KEYS = [
  "promptAdherence",
  "composition",
  "visualQuality",
  "textAccuracy",
  "faceEmphasis",
  "overallSuitability",
] as const;
export type ReviewDimensionKey = (typeof REVIEW_DIMENSION_KEYS)[number];
export type ReviewScore = 1 | 2 | 3 | 4 | 5 | "na";

export interface ReviewDimension {
  score: ReviewScore;
  notes?: string;
}

export interface ManualReview {
  caseId: string;
  reviewer: string;
  reviewedAt: string;
  verdict: ReviewVerdict;
  dimensions: Record<ReviewDimensionKey, ReviewDimension>;
  notes: string;
}

export interface ReviewFile {
  schemaVersion: 1;
  runId: string;
  updatedAt: string;
  reviews: Record<string, ManualReview>;
}

export type ReviewInput = {
  reviewer: string;
  verdict: ReviewVerdict;
  dimensions: Record<ReviewDimensionKey, ReviewScore | ReviewDimension>;
  notes?: string;
};

// ---------------------------------------------------------------------------
// Dataset
// ---------------------------------------------------------------------------

export interface DatasetManifest {
  schemaVersion: 1;
  name: string;
  title?: string;
  description?: string;
  casesDir: string;
}

export interface CaseValidationRules {
  expectedJobStatus: string;
  expectedMessageStatus: string;
  requireImageUrl: boolean;
  minBytes: number;
  requireDecodableImage: boolean;
  allowedFormats?: ImageFormat[];
  minWidth?: number;
  minHeight?: number;
  aspectRatioTolerance: number;
  maxLatencyMs?: number;
}

export interface CaseLlmJudgeRules {
  enabled?: boolean;
  minOverall?: number;
  minScores?: Partial<Record<ReviewDimensionKey, number>>;
  requiredPassDimensions?: ReviewDimensionKey[];
  extraCriteria?: string[];
}

export interface EvalCase {
  id: string;
  title?: string;
  category: string;
  prompt: string;
  enhancedPrompt?: string;
  usedEnhancedPrompt?: boolean;
  preferences: Record<string, string | boolean>;
  model: {
    providerModelId: string;
  };
  aspectRatio: string;
  resolution: string;
  referenceImage?: string;
  continueFrom?: string;
  validation: CaseValidationRules;
  manualReview?: {
    notes: string[];
  };
  llmJudge?: CaseLlmJudgeRules;
}

export interface LoadedDataset {
  manifest: DatasetManifest;
  manifestPath: string;
  rootDir: string;
  cases: EvalCase[];
  caseFiles: Map<string, string>;
}

// ---------------------------------------------------------------------------
// API payloads (public gateway -> generation-worker / wallet contracts)
// ---------------------------------------------------------------------------

export interface ModelSummary {
  id: string;
  provider: string;
  providerModelId: string;
  title: string;
  supportedAspectRatios: string[];
  supportedResolutions: string[];
  visible?: boolean;
}

export interface WalletSummary {
  balanceCoins: number;
  reservedCoins: number;
}

export interface QuoteResult {
  kind: string;
  coinCost: number;
}

export interface SessionSummary {
  id: string;
  latestInteractionId: string | null;
  latestMessageId: string | null;
  latestAssistantMessageId: string | null;
}

export interface MessageSummary {
  id: string;
  sessionId?: string;
  status: string;
  imageUrl: string | null;
  mimeType: string | null;
  width: number | null;
  height: number | null;
  error: string | null;
  completedAt: string | null;
  interactionId?: string | null;
}

export interface GenerateApiResponse {
  session: SessionSummary;
  job: {
    id: string;
    status: string;
    coinCost?: number;
    billing?: string;
  };
  userMessage?: {
    id: string;
    status?: string;
  };
  assistantMessage?: {
    id: string;
    status?: string;
  };
  providerInput?: string;
  isFirstTurn?: boolean;
}

export interface JobPollResponse {
  job: {
    id: string;
    sessionId?: string | null;
    messageId?: string | null;
    status: string;
    error?: string | null;
    completedAt?: string | null;
    coinCost?: number;
  };
  message: MessageSummary | null;
}

export interface UploadReferenceResponse {
  url: string;
  key?: string;
  contentType?: string;
  size?: number;
  folder?: string;
}

export interface GenerateRequestPayload {
  originalPrompt: string;
  modelId: string;
  requiredAspectRatio: string;
  requiredResolution: string;
  preferences: Record<string, string | boolean>;
  enhancedPrompt?: string;
  usedEnhancedPrompt?: boolean;
  sessionId?: string;
  referenceImageUrls?: string[];
}

export interface ImageDownload {
  attempted: boolean;
  ok: boolean;
  status: number | null;
  contentType: string | null;
  bytes: number | null;
  buffer: Buffer | null;
  error: string | null;
  durationMs: number;
  finalUrl: string | null;
}

export interface DecodedImage {
  format: ImageFormat;
  mimeType: string;
  width: number;
  height: number;
}

// ---------------------------------------------------------------------------
// Automated validation and per-case results
// ---------------------------------------------------------------------------

export type ValidationCheckId =
  | "completion_status"
  | "image_url"
  | "image_download"
  | "image_bytes"
  | "min_file_size"
  | "image_format"
  | "dimensions"
  | "aspect_ratio"
  | "latency";

export interface ValidationCheck {
  id: ValidationCheckId;
  label: string;
  pass: boolean;
  detail: string;
  expected?: string | number | boolean | null;
  actual?: string | number | boolean | null;
}

export type CaseStage =
  | "dependency"
  | "account"
  | "model"
  | "reference_upload"
  | "generate"
  | "poll"
  | "timeout"
  | "metadata"
  | "unexpected";

export interface CaseErrorInfo {
  stage: CaseStage;
  message: string;
  code?: string;
  statusCode?: number;
}

export interface CaseTimings {
  generateRequestMs: number | null;
  pollDurationMs: number | null;
  imageDownloadMs: number | null;
  pollCount: number;
}

export interface PersistedImageInfo {
  url: string | null;
  localPath: string | null;
  downloadStatus: number | null;
  downloadError: string | null;
  contentType: string | null;
  bytes: number | null;
  format: ImageFormat | null;
  width: number | null;
  height: number | null;
  sha256: string | null;
}

// ---------------------------------------------------------------------------
// LLM-as-judge
// ---------------------------------------------------------------------------

export type LlmJudgeStatus =
  | "skipped"
  | "not_run"
  | "passed"
  | "failed"
  | "error";

export interface LlmJudgeDimensionOutput {
  score: ReviewScore;
  notes?: string;
}

export interface LlmJudgeModelOutput {
  verdict: ReviewVerdict;
  summary: string;
  issues: string[];
  dimensions: Record<ReviewDimensionKey, LlmJudgeDimensionOutput>;
}

export interface CaseLlmJudgeResult {
  status: LlmJudgeStatus;
  passed: boolean;
  model: string;
  provider: string;
  judgedAt: string;
  durationMs: number;
  failureReasons: string[];
  output: LlmJudgeModelOutput | null;
  error: string | null;
  rules: {
    minOverall: number;
    minScores: Partial<Record<ReviewDimensionKey, number>>;
    requiredPassDimensions: ReviewDimensionKey[];
  } | null;
}

export interface LlmJudgeFile {
  schemaVersion: 1;
  runId: string;
  caseId: string;
  fingerprint: PromptFingerprint | null;
  judge: CaseLlmJudgeResult;
}

export interface EvalCaseResult {
  schemaVersion: 1;
  runId: string;
  caseId: string;
  title: string | null;
  category: string;
  targeted: boolean;
  dependency: {
    continueFrom: string | null;
    ancestors: string[];
  };
  passed: boolean;
  structuralPassed: boolean;
  judge: CaseLlmJudgeResult | null;
  failureReasons: string[];
  validation: ValidationCheck[];
  error: CaseErrorInfo | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  latencyMs: number | null;
  timings: CaseTimings;
  accountId: string | null;
  model: {
    id: string;
    provider: string;
    providerModelId: string;
    title: string;
  } | null;
  session: {
    id: string | null;
    sourceCaseId: string | null;
    isFollowUp: boolean;
  };
  reference: {
    fixturePath: string;
    filename: string;
    contentType: string;
    uploadedUrl: string;
    uploadMs: number;
  } | null;
  request: {
    body: GenerateRequestPayload;
    idempotencyKey: string;
    correlationId: string;
  } | null;
  response: {
    jobId: string;
    assistantMessageId: string | null;
    initialJobStatus: string;
    coinCost: number | null;
    billing: string | null;
    providerInput: string | null;
    isFirstTurn: boolean | null;
  } | null;
  job: {
    status: string;
    error: string | null;
    completedAt: string | null;
  } | null;
  message: {
    status: string;
    imageUrl: string | null;
    mimeType: string | null;
    width: number | null;
    height: number | null;
    error: string | null;
    completedAt: string | null;
  } | null;
  image: PersistedImageInfo | null;
}

// ---------------------------------------------------------------------------
// Run metadata and summaries
// ---------------------------------------------------------------------------

export interface LatencyStats {
  count: number;
  minMs: number | null;
  maxMs: number | null;
  avgMs: number | null;
  p50Ms: number | null;
  p90Ms: number | null;
  p95Ms: number | null;
}

export type RunStatus =
  | "running"
  | "completed"
  | "completed_with_failures"
  | "error";

export interface RunMetadata {
  schemaVersion: 1;
  kind: "thumbcraft-eval-run";
  runId: string;
  createdAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  status: RunStatus;
  error: string | null;
  tool: {
    name: string;
    version: string;
  };
  environment: {
    node: string;
    platform: string;
  };
  dataset: {
    schemaVersion: number;
    name: string;
    title: string | null;
    caseCount: number;
    selectedCaseIds: string[];
    executedCaseIds: string[];
  };
  api: {
    baseUrl: string;
    authMode: string;
  };
  options: {
    modelIdOverride: string | null;
    pollIntervalMs: number;
    pollTimeoutMs: number;
    maxConsecutivePollErrors: number;
    structuralOnly: boolean;
  };
  promptFingerprint: PromptFingerprint | null;
  llmJudge: {
    enabled: boolean;
    provider: string;
    model: string;
    rubricVersion: number;
  } | null;
  accounts: Array<{
    id: string;
    mode: string;
  }>;
}

export interface ManualReviewSummaryEntry {
  status: "pending" | "reviewed";
  verdict: ReviewVerdict | null;
  reviewer: string | null;
  reviewedAt: string | null;
}

export interface ManualReviewSummary {
  total: number;
  reviewed: number;
  passed: number;
  failed: number;
  pending: number;
  cases: Record<string, ManualReviewSummaryEntry>;
}

export interface SummaryCaseRow {
  caseId: string;
  title: string | null;
  category: string;
  targeted: boolean;
  automatedPassed: boolean;
  structuralPassed: boolean;
  evalPassed: boolean;
  judgeStatus: LlmJudgeStatus | null;
  judgeVerdict: ReviewVerdict | null;
  failureReasons: string[];
  latencyMs: number | null;
  imageUrl: string | null;
  imageLocalPath: string | null;
  manualReviewStatus: "pending" | "reviewed";
  manualVerdict: ReviewVerdict | null;
  reviewer: string | null;
}

export interface LlmJudgeSummary {
  enabled: boolean;
  total: number;
  judged: number;
  passed: number;
  failed: number;
  skipped: number;
  notRun: number;
  errors: number;
  passRate: number;
  cases: Record<
    string,
    {
      status: LlmJudgeStatus;
      passed: boolean;
      verdict: ReviewVerdict | null;
    }
  >;
}

export interface EvalPassSummary {
  total: number;
  passed: number;
  failed: number;
  passRate: number;
}

export interface RunSummary {
  schemaVersion: 1;
  kind: "thumbcraft-eval-summary";
  runId: string;
  generatedAt: string;
  createdAt: string;
  finishedAt: string | null;
  dataset: {
    name: string;
    title: string | null;
  };
  automated: {
    total: number;
    passed: number;
    failed: number;
    passRate: number;
    executedTotal: number;
    prerequisites: number;
  };
  eval: EvalPassSummary;
  llmJudge: LlmJudgeSummary;
  promptFingerprint: PromptFingerprint | null;
  manualReview: ManualReviewSummary;
  latencyMs: {
    attempted: LatencyStats;
    passed: LatencyStats;
  };
  results: SummaryCaseRow[];
}

export interface RunListItem {
  runId: string;
  createdAt: string;
  finishedAt: string | null;
  status: RunStatus;
  total: number;
  passed: number;
  failed: number;
  passRate: number;
  manualReviewed: number;
  manualPending: number;
  judgePassed: number;
  judgeFailed: number;
  evalPassRate: number;
}
