# @thumbcraft/eval-runner

Standalone manual evaluation tool for ThumbCraft AI. It drives the **real public generation API** through the gateway against the version-controlled golden dataset, validates structural output properties, records latency, tracks manual visual review separately, and builds shareable proof packs.

**Not part of CI.** Unit tests are pure (no live services, DB, or provider calls). Live runs require the local stack and provider/S3 configuration; see [evals/README.md](../../evals/README.md) for prerequisites, dataset schema, commands, result layout, manual review, and proof packs.

## Commands

From the repository root:

```bash
pnpm eval:golden                         # full golden dataset
pnpm eval:case <caseId>                  # one case + prerequisites
pnpm eval:report [runId] [--json]        # summarize a run (or --list runs)
pnpm eval:review <runId> <caseId> ...    # record manual review
pnpm eval:pack [runId]                   # build proof pack dir + zip
```

Direct package scripts (`pnpm --filter @thumbcraft/eval-runner eval:golden`, etc.) run the same CLI via `tsx src/cli.ts`. Built binary: `dist/cli.js` (`thumbcraft-eval`).

## Configuration

All environment variables are optional; see [`.env.example`](./.env.example). `packages/eval-runner/.env` is loaded first, then the repository-root `.env`, without overriding already-set values.

- API: `EVAL_API_BASE_URL` (default `http://localhost:3000`), timeouts, poll interval/limit.
- Auth precedence: `EVAL_AUTH_TOKEN` → `EVAL_EMAIL` + `EVAL_PASSWORD` login → bootstrap via `/api/signup` + MailHog OTP (`EVAL_ALLOW_BOOTSTRAP=true` permits extra accounts).
- Model: `EVAL_MODEL_ID` or `--model-id` overrides `providerModelId` lookup from `GET /api/models`.
- Paths: `EVAL_DATASET` (`evals/dataset.json`), `EVAL_RESULTS_DIR` (`evals/results`), `EVAL_PACKS_DIR` (`evals/proof-packs`).

## Modules

| File | Responsibility |
|------|----------------|
| `src/schema.ts`, `src/dataset.ts` | Zod dataset/case validation, fixture path checks, prerequisite graph + execution plan |
| `src/env.ts` | Env loading and option resolution |
| `src/api-client.ts` | Gateway/wallet/MailHog HTTP calls (multipart uploads, polling) |
| `src/account-pool.ts` | Auth modes, bootstrap accounts, coin-aware account allocation per case family |
| `src/runner.ts` | Per-case orchestration, polling, isolation, persistence, finalization |
| `src/image.ts`, `src/validators.ts` | Image header decode/dimensions and configurable automated checks |
| `src/stats.ts`, `src/report.ts` | Latency stats, summary JSON/Markdown |
| `src/store.ts` | Run directory layout, snapshots, results, reviews |
| `src/review.ts` | Manual review dimensions/scores/verdicts and persistence |
| `src/proof-pack.ts`, `src/zip.ts` | Proof pack builder and pure-Node ZIP writer |
| `src/cli-args.ts`, `src/cli-main.ts`, `src/cli.ts` | CLI parsing, command handlers, formatting, exit codes |

## Development

```bash
pnpm --filter @thumbcraft/eval-runner test
pnpm --filter @thumbcraft/eval-runner typecheck
pnpm --filter @thumbcraft/eval-runner build
```

Dependencies are kept minimal (`zod`, `dotenv`; `tsx`/`vitest`/`typescript` for dev). The output image decoder and ZIP writer are implemented in-package without native modules or production image/archive dependencies.
