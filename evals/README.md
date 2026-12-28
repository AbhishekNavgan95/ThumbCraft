# Golden-set evaluations

The golden evaluation pipeline lives in [`packages/eval-runner`](../packages/eval-runner) (`@thumbcraft/eval-runner`). It is a standalone developer CLI that drives the **real public generation API**, validates the resulting output, stores structured results, tracks manual review separately, and builds shareable proof packs.

**Not part of CI.** A full run calls a real image provider, costs coins/money, and takes time. Runner unit tests are pure and never call live services.

## Prerequisites

Start the local stack (Postgres, RabbitMQ, Redis, MailHog) and the app processes (gateway, auth, wallet, generation-worker, notification as needed), and configure the provider/S3 keys for `generation-worker` (for example in `apps/generation-worker/.env`). The runner talks to the gateway at `EVAL_API_BASE_URL` (default `http://localhost:3000`), uploads reference fixtures through the public upload API, and downloads generated images from the returned URL.

Configuration is read from environment variables, with `packages/eval-runner/.env` loaded first and the repository root `.env` loaded second without overriding existing values. See [`packages/eval-runner/.env.example`](../packages/eval-runner/.env.example) for all options.

### Authentication

The runner picks the first available option:

1. **Static JWT** — `EVAL_AUTH_TOKEN`. Must be signed with the shared `JWT_SECRET`.
2. **Existing account** — `EVAL_EMAIL` + `EVAL_PASSWORD`. Logs in through `POST /api/login`.
3. **Local bootstrap** — when neither of the above is set (or `EVAL_ALLOW_BOOTSTRAP=true` permits extra accounts), signs up through `/api/signup`, reads the OTP from MailHog (`EVAL_MAILHOG_URL`, default `http://localhost:8025`), and verifies through `/api/verify-otp`.

The runner quotes each job through the wallet API and allocates accounts so the account for a case family has enough coins for the case and any dependents/prerequisites it still needs. Bootstrap accounts start with the welcome bonus. Use `EVAL_ALLOW_BOOTSTRAP=true` when a configured token/credentials account runs low.

## Golden dataset

`evals/dataset.json` is the dataset manifest:

```json
{
  "schemaVersion": 1,
  "name": "thumbcraft-golden",
  "title": "ThumbCraft Golden Evaluation Set",
  "casesDir": "cases"
}
```

Case files live in `evals/cases/*.json` and are validated with Zod on load. Each case defines:

- `id`, `title`, `category`
- `prompt` (required), optional `enhancedPrompt` / `usedEnhancedPrompt`
- `preferences` (public preference-catalog values)
- `model.providerModelId`
- `aspectRatio`, `resolution`
- optional `referenceImage` path relative to the dataset root (validated against path traversal and uploaded through `POST /api/uploads/reference`)
- optional `continueFrom` — parent case ID for multi-turn continuity; the parent (and any ancestors) run automatically first and share the parent's session/account
- `validation` — configurable per-case checks (defaults shown below)
- `manualReview.notes` — optional reviewer guidance

Default validation rules:

```json
{
  "expectedJobStatus": "captured",
  "expectedMessageStatus": "completed",
  "requireImageUrl": true,
  "minBytes": 1,
  "requireDecodableImage": true,
  "allowedFormats": ["jpeg", "png", "webp", "gif"],
  "minWidth": null,
  "minHeight": null,
  "aspectRatioTolerance": 0.08,
  "maxLatencyMs": null
}
```

`allowedFormats`, `minWidth`, `minHeight`, and `maxLatencyMs` are omitted unless set. If `requireImageUrl` is `false` and no image URL is returned, image-dependent checks are skipped while completion/latency checks still run.

### Current coverage

| Case | Category | Feature under test |
|------|----------|--------------------|
| `01-first-turn-full-preferences` | `preference-assembly` | First-turn assembly + nearly full preference catalog |
| `02-no-text-photoreal-product` | `text-disabled` | `includeText=No` |
| `03-exact-text-overlay` | `text-rendering` | Exact `textContent` + `textStyle` + strong face emphasis |
| `04-face-emphasis-creator` | `face-emphasis` | `faceEmphasis=Strong` |
| `05-gaming-mrbeast-energy` | `style-range` | Niche / mood / visualStyle extremes |
| `06-aspect-square-1x1` | `aspect-ratio` | Aspect `1:1` (tolerance 0.05) |
| `07-aspect-vertical-9x16` | `aspect-ratio` | Aspect `9:16` |
| `08-color-accent-not-wash` | `color-control` | `primaryColor` as accent (not full-frame wash) |
| `09-enhanced-prompt-path` | `prompt-enhancement` | `usedEnhancedPrompt` (enhanced text wins) |
| `10-follow-up-iterate` | `multi-turn` | Follow-up turn via `continueFrom` + `previousInteractionId` |
| `11-reference-image-edit` | `reference-image` | Multimodal reference image fixture (`evals/fixtures/reference-subject.png`) |
| `12-composition-lighting-background` | `composition` | Composition + lighting + background combo |
| `13-illustration-anime-style` | `style-range` | Non-photoreal `visualStyle` (Anime) |
| `14-3d-render-education` | `style-range` | `3D Render` + education niche |

## Commands

Run from the repository root:

```bash
pnpm eval:golden                              # run the full golden dataset
pnpm eval:case 10-follow-up-iterate            # run one case (+ auto-run prerequisites)
pnpm eval:report --list                        # list stored runs
pnpm eval:report <runId>                       # human-readable summary of a run
pnpm eval:report <runId> --json                # machine-readable summary JSON
pnpm eval:review <runId> <caseId> [options]    # record manual review for a case
pnpm eval:judge [runId] [--case <id> ...]      # re-run LLM judge on stored images
pnpm eval:pack [runId]                         # build proof pack dir + zip (latest run if omitted)
```

Useful options:

- `--dataset <path>` (run/case), `--results-dir <path>`, `--packs-dir <path>`
- `--model-id <uuid>` (run/case) or `EVAL_MODEL_ID` — override dataset model lookup with a visible model UUID
- `pnpm --filter @thumbcraft/eval-runner eval:golden` and sibling scripts also work directly; `thumbcraft-eval --help` is available after building the package (`bin: dist/cli.js`).

### How run/case behaves

1. Loads and validates the dataset and builds an execution plan. For `case <id>`, prerequisite ancestors referenced by `continueFrom` are ordered first and executed automatically; only the requested case counts toward the targeted pass rate. If a prerequisite fails, dependent cases are recorded as failed/blocked without calling the generate API.
2. Resolves each case's model via `GET /api/models` (`providerModelId`, visible only) unless `--model-id`/`EVAL_MODEL_ID` is provided. A missing `--model-id` is a run-level error; a missing/unsupported case model fails that case in the `model` stage.
3. For reference-image cases, uploads the fixture through `POST /api/uploads/reference` (multipart field `image`) and sends the returned URL as `referenceImageUrls`.
4. Quotes and reserves coins through wallet endpoints, then calls `POST /api/generate` through the gateway and polls `GET /api/jobs/:jobId` until a terminal status (`captured`, `failed`, `released`) or the poll timeout. Latency is measured from immediately before `POST /api/generate` until the terminal status is observed; nonterminal timeouts/failures keep `latencyMs: null`. Transient poll errors are tolerated up to `EVAL_MAX_CONSECUTIVE_POLL_ERRORS` (default 3).
5. Downloads the image from the returned URL (without the gateway Authorization header), persists it under the run's `images/` directory, and runs the validators.
6. Isolates per-case failures (network, API, provider, validation, download) so the rest of the run continues. Results are persisted after each case.

### Automated validators

Automated validation covers structure and transport only. It never measures visual/prompt quality:

| Check ID | Verifies |
|----------|----------|
| `completion_status` | Job status matches `expectedJobStatus` and message status matches `expectedMessageStatus` |
| `image_url` | Image URL is present when required and is a valid http(s) URL |
| `image_download` | Image URL downloads successfully (`HTTP 2xx` within `EVAL_DOWNLOAD_TIMEOUT_MS`) |
| `image_bytes` | Downloaded body is non-empty |
| `min_file_size` | Downloaded bytes ≥ `minBytes` |
| `image_format` | Bytes decode as a supported format (PNG/JPEG/WebP/GIF header/dimension parse) and match `allowedFormats` when configured |
| `dimensions` | Width ≥ `minWidth`, height ≥ `minHeight` when configured |
| `aspect_ratio` | Width/height matches the case `aspectRatio` within `aspectRatioTolerance` |
| `latency` | Terminal latency ≤ `maxLatencyMs` when configured |

A targeted case passes only if every structural check passes. Structural pass/fail and pass rate include **only targeted cases**, not auto-run prerequisites; results include a `targeted` flag.

### LLM-as-judge (vision quality)

When enabled, the runner scores each generated thumbnail with a low-cost **vision model** (default **`gpt-4o-mini`**) on the same six dimensions as manual review. Enable by setting `OPENAI_API_KEY` or `EVAL_JUDGE_API_KEY` (optionally `EVAL_LLM_JUDGE_ENABLED=false` to disable). Use `pnpm eval:golden --structural-only` for structural validators only.

- **Eval pass** = structural pass **and** judge pass (when judge is enabled).
- **Prompt fingerprint** in `run.json` / `summary.json` tracks `generation-base` + preference catalog + judge rubric versions for regression comparisons after prompt changes.
- **Re-judge without re-generation:** `pnpm eval:judge [runId]` scores stored `images/` again (cheap when only prompts/rubric changed).

Per-case optional `llmJudge` in `evals/cases/*.json`:

```json
"llmJudge": {
  "enabled": true,
  "minOverall": 3,
  "minScores": { "textAccuracy": 4 },
  "requiredPassDimensions": ["textAccuracy"],
  "extraCriteria": ["Blue accent only, not full-frame wash"]
}
```

Judge artifacts: `judge/<caseId>.json` plus embedded `judge` on `results/<caseId>.json`.

### What is stored

Each invocation creates a unique run directory `evals/results/<runId>/` (run ID is an ISO timestamp plus random suffix):

```text
evals/results/<runId>/
  run.json                       # run metadata (ID, status, timestamps, config/auth mode, model override)
  summary.json                   # totals, pass %, per-case rows, latency stats, manual review summary
  summary.md                     # human-readable report
  reviews.json                   # present after the first manual review
  inputs/
    dataset.json                 # snapshot of dataset manifest
    plan.json                    # selected/targeted/ordered cases + dependency graph
    cases/<caseId>.json          # snapshot of each executed case
    fixtures/<caseId>/<file>     # copied reference fixture(s)
  results/<caseId>.json          # structural checks, judge summary, failure reasons, latency, image refs
  images/<caseId>.<ext>          # downloaded generated image when available
  judge/<caseId>.json            # full LLM judge payload when judge ran
```

`run.json` status is `running` while executing, then `completed`, `completed_with_failures`, or `error` (global preflight/run error; an interrupted run remains `running` in metadata). Exit codes: `0` success (all targeted **eval** passes when judge enabled, else structural), `1` failures/runtime/config error, `2` CLI usage error.

Reports include totals (passed/failed/pass %), per-case results and failure reasons, per-case latency plus min/avg/P50/P90/P95/max for attempted and passed cases, local/remote output references, run ID, timestamps, and manual review status. `pnpm eval:report --list` lists stored run IDs and summaries.

## Manual review

Manual visual review is intentionally separate from automated validation. The six dimensions (each scored `1`–`5` or `na`) are:

- `promptAdherence`
- `composition`
- `visualQuality`
- `textAccuracy`
- `faceEmphasis`
- `overallSuitability`

Open the generated image (from `evals/results/<runId>/images/` or the S3 URL) alongside the case's `manualReview.notes`, then record a verdict and notes:

```bash
pnpm eval:review <runId> <caseId> \
  --reviewer "Your Name" \
  --verdict pass \
  --scores promptAdherence=4,composition=4,visualQuality=4,textAccuracy=3,faceEmphasis=4,overallSuitability=4 \
  --dimension-note textAccuracy="Reading clearly at small size" \
  --notes "Strong thumbnail; text slightly tight on the left edge"

# or repeated per-dimension flags
pnpm eval:review <runId> <caseId> --reviewer "Your Name" --verdict pass \
  --score promptAdherence=4 --score overallSuitability=4 \
  --dimension-note overallSuitability="Ship-ready"
```

When required flags are omitted and the terminal is interactive (TTY), the CLI prompts for the reviewer, verdict, each dimension score (default `na`), and overall notes. Valid verdicts are `pass`/`fail`; valid dimension names are the six keys above (camelCase, also matched case-insensitively with spaces/underscores/hyphens ignored).

Reviewing updates `reviews.json`, `summary.json`, and `summary.md` without changing automated results or pass rates. The report shows per-case review status (`pending` or `reviewed`), verdict, reviewer, and scores. Automated checks passing never implies visual success; record visual judgment manually.

## Proof pack

```bash
pnpm eval:pack            # latest valid run
pnpm eval:pack <runId>    # specific run
```

Creates `evals/proof-packs/thumbcraft-eval-<runId>/` and sibling `.zip` (pure Node, no extra dependencies):

```text
evals/proof-packs/thumbcraft-eval-<runId>/
  README.md                   # human-readable index with automated + manual status and case table
  manifest.json               # machine-readable index: S3 URLs, file paths, metrics, per-case metadata
  run.json                    # run metadata snapshot
  summary.json                # summary snapshot
  summary.md                  # human-readable summary snapshot
  reviews.json                # present when reviews exist
  cases/<caseId>/
    case.json                 # input snapshot (prompt, preferences, model, rules, manual notes)
    result.json               # automated validation result, checks, latency, image/S3 refs
    review.json               # { status: "pending" | "reviewed", ... }
    image.<ext>               # generated image when downloaded
    reference.<ext>           # copied reference fixture when the case used one
```

Proof packs are self-contained snapshots including inputs, preferences, generated images, validation results, latency, manual review status/notes, and S3 URLs. `evals/results/*` and `evals/proof-packs/` are gitignored. Upload the folder or sibling `.zip` to share evidence externally; proof packs demonstrate manual evaluation evidence, not production performance or visual quality by themselves.

## Adding or changing cases

1. Add/edit a JSON case under `evals/cases/` using the schema above; keep `id` unique and kebab-case, and use `continueFrom` only for existing cases (no cycles).
2. Put reference images under `evals/fixtures/` and reference them relative to the dataset root.
3. To add a new dataset, create a manifest JSON with `casesDir` and run with `--dataset <path>`.
4. Automated checks only need the base schemas/validators. Run runner unit tests with `pnpm --filter @thumbcraft/eval-runner test` (pure, no live services) and `pnpm --filter @thumbcraft/eval-runner typecheck`/`build`.
