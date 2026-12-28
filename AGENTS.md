# AGENTS.md — ThumbCraft AI Agent Context & Architecture Guide

> **Read this before exploring or changing the repository.**
> This file is the shared context handoff for future agents. It distills the architecture, implementation details, verified findings, and known gaps documented in `ARCHITECTURE_AUDIT.md` and `ENGINEERING_AUDIT.md`.

## Audit baseline and evidence rules

- **Baseline commit inspected:** `3c63b444b5010aaf36078065a6057aed55509202` (`main`).
- **Reference audit documents in project root:**
  - `ARCHITECTURE_AUDIT.md` — detailed service/communication/RabbitMQ/sequence/workflow audit.
  - `ENGINEERING_AUDIT.md` — engineering/CV-oriented audit with top decisions, features, hidden achievements, technology matrix, gaps, and CV bullets.
- **Inspection method:** static source/config/schema/test/eval inspection. Tests, builds, services, external APIs, migrations, and runtime behavior were **not executed** while producing these audits.
- **Rule for future agents:** verify against source, not only README/planning docs, package dependencies, comments, or unused config. `README.md`, `plan/`, `deploymentPlan.md`, and `developmentplan.md` describe intent and may not match implementation. `legacy backend/` is outside the active workspace.
- **Classification vocabulary to preserve when documenting findings:**
  - **Fully implemented**
  - **Partially implemented**
  - **Configured but unused**
  - **Planned or not implemented**
- **Do not overstate maturity:** this is an early-stage hybrid distributed microservices project. Do not claim production deployment, HA, autoscaling, CI/CD, CQRS, event sourcing, formal Saga, end-to-end exactly-once, outbox everywhere, or production SLAs unless the code changes to prove it.

---

## 1. Quick orientation

ThumbCraft AI is an AI-powered thumbnail-generation SaaS monorepo:

- **Language/runtime:** TypeScript on Node.js (`>=20.19.0`), ES modules.
- **Workspace/tooling:** pnpm `9.15.0` workspaces (`packages/*`, `apps/*`) + Turborepo.
- **Frontend:** React + Vite + Tailwind CSS + Zustand + Axios SPA.
- **Backend framework:** Fastify (one separate process per service, except `generation-worker` combines HTTP API + BullMQ Worker + outbox relay in one process).
- **State:** PostgreSQL + Prisma (logical database-per-service, one local Postgres server in Compose).
- **Async integration events:** RabbitMQ (`platform.events` topic exchange).
- **Async background jobs:** Redis + BullMQ (`image-generation` queue).
- **Storage:** AWS S3 via `@aws-sdk/client-s3` and S3 presigner.
- **AI:** Gemini Interactions API for image generation (implemented); OpenAI Chat Completions for prompt enhancement (implemented); OpenAI image adapter is a placeholder that throws 501.
- **Payments:** Stripe Checkout + direct raw-body signed webhook.
- **Email:** Nodemailer + SMTP (MailHog locally).

### Root commands (`package.json`)

| Command | What it does |
|---|---|
| `pnpm dev` | `turbo run dev --filter=./apps/* --parallel` |
| `pnpm dev:watch` | `turbo run dev --parallel` |
| `pnpm dev:stop` | `node infra/scripts/kill-dev-ports.mjs` |
| `pnpm build` | `turbo run build` |
| `pnpm lint` | `turbo run lint` |
| `pnpm test` | `turbo run test` |
| `pnpm test:prepare` | `node infra/scripts/ensure-test-databases.mjs` — creates/migrates `wallet_test` and `generation_test` |
| `pnpm typecheck` | `turbo run typecheck` |
| `pnpm eval:golden` | Manual full golden-set eval via `@thumbcraft/eval-runner` (real API + provider calls; not CI) |
| `pnpm eval:case <caseId>` | Run one golden case (+ auto-run `continueFrom` prerequisites) |
| `pnpm eval:pack [runId]` | Build proof pack directory + zip (latest valid run if omitted) |
| `pnpm eval:report [runId]` | Human/JSON summary of a stored run (`--list`, `--json`) |
| `pnpm eval:review <runId> <caseId>` | Record manual visual review (separate from automated checks) |
| `pnpm infra:up` / `infra:down` | `docker compose up -d` / `down` |
| `pnpm infra:bootstrap` | `node infra/scripts/bootstrap-rabbitmq.mjs` — declares exchange/queues/bindings |

**Turbo notes (`turbo.json`):** `build` depends on `^build` and outputs `dist/**` and `src/generated/**`; `dev` depends on `^build`, is persistent and uncached; `test` has env inputs and coverage outputs.

---

## 2. Applications, services, and package map

| Path | Runtime | Persistent store / dependencies | Verified responsibilities |
|---|---|---|---|
| `apps/frontend` | React/Vite SPA, dev port 5173; Axios to gateway | No DB | Login/signup/OTP/profile; models; sessions/messages; generate/enhance; wallet/packages/checkout/payment status; polling for terminal job/message status then wallet refresh. Only selected API/store/polling paths were audited. |
| `apps/api-gateway` | Fastify, default port 3000; no DB | HTTP upstream URLs; `RABBITMQ_URL` config and RabbitMQ packages exist but **unused** | Thin BFF/reverse proxy. JWT verification with shared `JWT_SECRET`; admin-role checks; injects `X-User-Id`, `X-User-Email`, `X-User-Name`, `X-User-Role`, `X-Correlation-Id`; forwards `Authorization` and `Idempotency-Key`; proxies JSON + multipart; aggregates `/health` for auth/wallet/worker. |
| `apps/auth-service` | Fastify, port 3001; Prisma + `auth_db`; RabbitMQ publisher, no consumer | PostgreSQL `auth_db` | Signup (pending user + hashed OTP), OTP verification (mark verified + JWT), login, profile, admin registration with invite secret. Publishes `auth.otp_requested` and `user.registered` directly. No event on login. |
| `apps/wallet-service` | Fastify, port 3002; Prisma + `wallet_db`; Stripe SDK; RabbitMQ publisher + consumer | PostgreSQL `wallet_db` | Wallet/balance; coin packages; quote; reserve/capture/release ledger; welcome bonus; Stripe customer + Checkout Session; direct raw-body Stripe webhook; idempotent purchase credit; checkout/payment status/transactions; consumes `user.registered`, `generation.completed`, `generation.failed`. |
| `apps/generation-worker` | Fastify port 3003 + BullMQ Worker + outbox relay in one process; Prisma + `generation_db`; Redis; RabbitMQ; S3; Gemini/OpenAI SDKs | `generation_db`, Redis, RabbitMQ, S3, external AI APIs | Models, sessions, messages, jobs, template gallery, uploads; generation intake (validation, prompt assembly, persistence, wallet quote/reserve, BullMQ enqueue); worker provider generation + S3 upload + finalization; prompt enhancement; outbox relay; health. |
| `apps/notification-service` | Fastify, port 3004; RabbitMQ consumer; Nodemailer SMTP | Config requires `DATABASE_URL`, but **no Prisma/DB client exists** and no DB usage found. | Consumes 6 routing keys from `notification.events`; sends OTP, welcome, purchase completed/failed, generation completed/failed emails. Calls `mail.verify()` at startup; failure exits the process. No retry/queue/DLQ/dedupe/persisted delivery log. |
| `packages/config` | `@platform/config` workspace lib | Zod + dotenv | `loadConfig(schema)` validates env and throws formatted field errors; `baseServiceSchema` defines `NODE_ENV`, `PORT`, `LOG_LEVEL`. |
| `packages/errors` | `@platform/errors` | — | `AppError` with typed codes (`VALIDATION_ERROR`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `INSUFFICIENT_FUNDS`, `CONFLICT`, `INTERNAL_ERROR`, `SERVICE_UNAVAILABLE`) and status/details. |
| `packages/logger` | `@platform/logger` | Pino | `createLogger({ service, level })`. |
| `packages/messaging-contract` | `@platform/messaging-contract` | — | Exchange, routing keys, queue names, `PlatformEvent<T>`, payload interfaces. TypeScript-only contract; no runtime schema validation/versioning. |
| `packages/rabbitmq-client` | `@platform/rabbitmq-client` | amqplib | `RabbitMQClient` connect/publish/consume/close wrapper around a single regular channel. |
| `packages/eval-runner` | `@thumbcraft/eval-runner` standalone CLI (`tsx src/cli.ts`; bin `dist/cli.js`) | `zod` + `dotenv`; pure-Node image decode + ZIP writer; HTTP to gateway/wallet/MailHog | Manual golden-set eval: dataset validation/planning, auth/bootstrap + account allocation, public `POST /api/generate` + job polling, image download/validation, run store (inputs/results/images), reports, manual review store, proof pack + zip. Pure unit tests; no DB/microservice. |
| `evals/` | Data + docs for manual eval | — | `dataset.json` manifest, 14 case JSON files with per-case validation rules + manual review notes, reference fixture, README. `results/` and `proof-packs/` generated/gitignored. |
| `infra/` | Local infra/vars scripts | — | `docker-compose.yml` (root), `infra/docker/Dockerfile.template`, `infra/scripts/*`, `infra/k8s/.gitkeep`. |
| `legacy backend/`, `plan/`, `reference/`, root plan docs | Inactive/historical/design material | — | Outside `apps/*`/`packages/*` workspace; do not treat as active runtime proof. |

---

## 3. Architecture diagram

```mermaid
flowchart LR
  FE["Frontend SPA<br/>React/Vite/Zustand"]
  GW["api-gateway :3000<br/>JWT edge auth + HTTP proxy"]
  AUTH["auth-service :3001<br/>users/OTP/JWT issuer"]
  WALLET["wallet-service :3002<br/>ledger + Stripe + AMQP consumer"]
  GEN["generation-worker :3003<br/>HTTP API + BullMQ Worker + outbox relay"]
  NOTIF["notification-service :3004<br/>AMQP consumer + SMTP"]

  PG[("PostgreSQL 16<br/>auth_db / wallet_db / generation_db<br/>+ unused notification_db + test DBs")]
  RMQ{{"RabbitMQ 3.13<br/>topic exchange platform.events"}}
  REDIS[("Redis 7<br/>BullMQ image-generation")]
  STRIPE["Stripe API + webhooks"]
  S3["AWS S3"]
  AI["Gemini Interactions + OpenAI"]
  SMTP["SMTP / MailHog"]

  FE -->|"HTTP + Bearer JWT"| GW
  GW -->|"HTTP proxy"| AUTH
  GW -->|"HTTP proxy"| WALLET
  GW -->|"JSON/multipart proxy"| GEN
  AUTH -->|"Prisma/SQL"| PG
  WALLET -->|"Prisma/SQL"| PG
  GEN -->|"Prisma/SQL"| PG
  GEN -->|"sync HTTP quote/reserve/release"| WALLET
  STRIPE -->|"direct signed webhook"| WALLET
  WALLET <-->|"Stripe API"| STRIPE
  GEN -->|"S3 upload/read"| S3
  GEN -->|"provider calls"| AI
  AUTH -->|"publish direct"| RMQ
  WALLET -->|"publish direct"| RMQ
  GEN -->|"outbox relay / direct enhance publish"| RMQ
  RMQ -->|"wallet.events"| WALLET
  RMQ -->|"notification.events"| NOTIF
  NOTIF -->|"SMTP"| SMTP
  GEN -->|"BullMQ enqueue"| REDIS
  REDIS -->|"BullMQ delivery"| GEN
```

### Architecture classification

- **System style:** early-stage hybrid distributed microservices (thin API Gateway/BFF + synchronous HTTP + selective RabbitMQ event-driven side effects + BullMQ background jobs).
- **Not a modular monolith:** separate Node/Fastify processes, separate packages/ports/DB URLs, network calls rather than in-process cross-domain imports, no cross-service DB tables/queries.
- **Not production-hardened:** local Compose provisions only infrastructure; app containers are commented out; no production manifests/CI found; single local instances of Postgres/RabbitMQ/Redis/SMTP; no service discovery.
- **Patterns genuinely present:** API Gateway/BFF, logical database-per-service, sync request-response, selective integration events, background job queue, partial transactional outbox (normal generation terminal events), idempotent ledger keys, compare-and-set state transitions, provider adapter/strategy.
- **Patterns NOT implemented:** CQRS, event sourcing, formal Saga (orchestration/choreography), 2PC/distributed transactions, outbox for all producers, DLQ/retry topology for RabbitMQ, distributed tracing/metrics backend, circuit breakers/rate limiting.

---

## 4. Data ownership and schemas

### Database ownership

- `auth-service` → `auth_db` (`apps/auth-service/prisma/schema.prisma`): users, OTP codes. Password and OTP hashes use bcryptjs with 10 rounds; OTP records have `expiresAt` and single-use `consumedAt`; user tracks verification time.
- `wallet-service` → `wallet_db` (`apps/wallet-service/prisma/schema.prisma`):
  - `Wallet`: `userId @unique`, `balanceCoins`, `reservedCoins`.
  - `Transaction`: types `welcome_bonus`, `purchase`, `reserve`, `capture`, `release`; statuses `pending/completed/failed`; unique `idempotencyKey`; unique `stripePaymentId`; optional `jobId`/`packageId`.
  - `CoinPackage` (coins, price/currency, Stripe product/price IDs, active).
  - `StripeCustomer` mapping `userId` ↔ `stripeCustomerId`.
  - `CheckoutSession` with statuses `pending/completed/failed/expired`, unique Stripe session ID, payment ID, failure reason, package/user metadata.
- `generation-worker` → `generation_db` (`apps/generation-worker/prisma/schema.prisma`):
  - `GenerationModel`: `provider` (`gemini`/`openai`), unique `providerModelId`, visible flag, `supportedAspectRatios[]`, `supportedResolutions[]`, sort order/indexes.
  - `GenerationSession`: user, optional title/category/pinned/status (`active`/`archived`), `latestInteractionId`, `latestMessageId`, `latestAssistantMessageId`, timestamps.
  - `GenerationMessage`: role (`user`/`assistant`), model relation, prompt fields (`originalPrompt`, `enhancedPrompt`, `usedEnhancedPrompt`, `providerInput`), preference JSON, reference image URLs/template IDs, required aspect ratio/resolution, assistant image fields (`imageUrl`, `mimeType`, width/height, `interactionId`), status (`queued/processing/completed/failed`), error, metadata, completedAt.
  - `GenerationJob`: kind (`generation`/`prompt_enhance`), status (`created/reserved/processing/captured/released/failed`), `coinCost`, unique `idempotencyKey`, optional session/message FKs, error/completedAt. Job `id` doubles as wallet `jobId` and BullMQ `jobId`.
  - `GenerationOutbox`: `id` = event ID/messageId, unique `jobId`, `routingKey`, JSON `payload`, `attempts`, `lastError`, `publishedAt`, createdAt; pending index on `(publishedAt, createdAt)`.
  - `TemplateCategory` and `ThumbnailTemplate` (admin-managed gallery; template image URLs).
- `notification-service` has no schema/client; `notification_db` in init SQL is unused.
- `infra/scripts/init-databases.sql` creates `auth_db`, `generation_db`, `wallet_db`, `notification_db`, plus test DBs `generation_test`, `wallet_test` on one local Postgres container.
- **No cross-service DB access found.** Service-to-service coordination is HTTP/RabbitMQ.

---

## 5. Synchronous HTTP surface and trust boundary

### Gateway behavior (`apps/api-gateway`)

- `plugins/auth.ts`:
  - `requireAuth`: reads `Authorization: Bearer ...`, verifies JWT with `config.JWT_SECRET`, parses payload `{ id, email, name, role }` (`role` `customer|admin`, defaults `customer`), sets `request.user`.
  - `optionalAuth`: attaches user if valid token, otherwise silently continues.
  - `requireAdmin`: `requireAuth` + role must be `admin`.
- `lib/http-client.ts`:
  - `buildDownstreamHeaders(request, extra?)` sends `X-Correlation-Id` and (if authenticated) `X-User-Id`, `X-User-Email`, `X-User-Name`, `X-User-Role`; forwards `Authorization` if present.
  - `proxyJson` fetches upstream, parses JSON or text; catch maps failure to `SERVICE_UNAVAILABLE` 503. **No timeout/retry/circuit breaker/rate limit.**
  - `checkServiceHealth` calls `${baseUrl}/health` with a 3s timeout.
- `app.ts`: Fastify body limit 2 MB; CORS `origin: true`, methods GET/HEAD/POST/PUT/PATCH/DELETE/OPTIONS, allowedHeaders `Content-Type`, `Authorization`, `Idempotency-Key`; multipart file limit 10 MB, 1 file; generates/respects `X-Correlation-Id`; registers routes.
- Proxy routes:
  - Auth: `/api/signup`, `/api/login`, `/api/admin/register`, `/api/verify-otp`, `/api/profile` (plus auth health).
  - Wallet: `/api/wallet`, `/api/wallet/packages` GET/POST, `/api/wallet/packages/:packageId` PATCH, `/api/wallet/quote`, `/api/wallet/reserve`, `/api/wallet/release`, `/api/wallet/checkout`, `/api/wallet/payments/:sessionId`, `/api/wallet/transactions`.
  - Worker: `/api/models*`, `/api/sessions*`, `/api/sessions/:id/messages`, `/api/template-categories*`, `/api/templates*`, `/api/generate`, `/api/enhance-prompt`, `/api/jobs/:jobId`; `/api/uploads/reference` → worker `/internal/uploads/reference`; `/api/uploads/template` → worker `/internal/uploads/template`.
  - **Dead proxy path:** `/api/history`, `DELETE /api/history`, `DELETE /api/history/:historyId` are proxied by gateway (`routes/history.ts`) but no matching route is registered in worker `app.ts`; they will fail at worker.
- Gateway `/health` returns `{ status: "ok", service, services: { auth, wallet, generation }, timestamp }` even if downstream checks return `"unavailable"`; **notification-service is not included**. `/ready` returns static ready.
- Gateway config includes `RABBITMQ_URL` and package dependencies include messaging/RabbitMQ packages, but **no RabbitMQ connection/publish/consume is created**. **Configured but unused.**
- Stripe webhook is deliberately **not** proxied through gateway; it goes directly to wallet-service for raw-body signature verification.

### Worker → wallet synchronous client

`apps/generation-worker/src/lib/wallet-client.ts` (`WalletClient`) calls wallet over `fetch` with JSON + `X-User-*` + `X-Correlation-Id` + forwarded `Authorization`:

- `POST /api/wallet/quote` with `{ kind: "generation" | "prompt_enhance" }`.
- `POST /api/wallet/reserve` with `{ jobId, amount }`.
- `POST /api/wallet/release` with `{ jobId }` for compensation.
- Used in `GenerateService.generate`, `EnhanceService.enhancePrompt`, and compensation branches.

### Trust boundary warning

- `wallet-service/src/plugins/auth.ts` and `generation-worker/src/plugins/auth.ts` authenticate **only** from `X-User-*` headers (no JWT verification).
- `auth-service/src/plugins/auth.ts` prefers `X-User-*` headers when present and only falls back to JWT verification.
- Gateway overwrites/injects user headers from the verified JWT when proxying (it does not pass arbitrary client `X-User-*` headers), so the model relies on **network isolation behind the gateway**. Direct access to internal service ports would allow impersonation. Do not describe this as hardened service-to-service auth.
- Gateway and auth-service share static `JWT_SECRET` env value (must be at least 16 chars). Admin registration checks `inviteSecret === config.ADMIN_INVITE_SECRET` by plain equality.

---

## 6. RabbitMQ integration events

### Topology (`packages/messaging-contract/src/index.ts`, `infra/scripts/bootstrap-rabbitmq.mjs`)

- Exchange: `platform.events`, type `topic`, durable.
- Queues are declared durable by both bootstrap and `RabbitMQClient.consume`.

| Queue | Bound routing keys | Publisher(s) | Consumer |
|---|---|---|---|
| `wallet.events` | `user.registered`, `generation.completed`, `generation.failed` | `auth-service` (user); `generation-worker` (generation) | `wallet-service` |
| `notification.events` | `auth.otp_requested`, `user.registered`, `generation.completed`, `generation.failed`, `wallet.purchase_completed`, `wallet.purchase_failed` | auth, generation, wallet (direct or outbox) | `notification-service` |
| `generation.worker` | `generation.requested` | **Nobody** | **Nobody** |

- `generation.requested` is declared in contract/bootstrap and `generation.worker` queue is bootstrapped, but **no publisher or consumer exists** in tracked source. Actual image-generation jobs use BullMQ/Redis queue `image-generation`. **Configured but unused.**

### Envelope and payloads

```ts
interface PlatformEvent<TPayload> {
  eventId: string;
  correlationId: string;
  timestamp: string;
  userId: string;
  jobId?: string;
  payload: TPayload;
}
```

- Publication (`packages/rabbitmq-client/src/index.ts`): UTF-8 JSON body, `contentType: "application/json"`, `persistent: true`, `messageId: event.eventId`, `correlationId: event.correlationId`.
- Payload shapes:
  - `auth.otp_requested`: `{ email, name, otp, expiresAt }`.
  - `user.registered`: `{ email, name }`.
  - `generation.completed`: `{ kind: "generation" | "prompt_enhance", imageUrls?: string[], enhancedPrompt?: string, email?, name? }`.
  - `generation.failed`: `{ kind: "generation" | "prompt_enhance", error, email?, name? }`.
  - `wallet.purchase_completed`: `{ email, name, coins, packageName, stripePaymentId }`.
  - `wallet.purchase_failed`: `{ email, name, coins, packageName, reason }`.
  - `generation.requested` (unused): `{ modelId, type, prompt, filters, inputImageUrl?, enhancePrompt, coinCost }`.

### Actual runtime semantics and caveats

- `RabbitMQClient.connect`: creates a regular `amqplib` **Channel** (not `ConfirmChannel`) and asserts durable topic exchange.
- `RabbitMQClient.publish`: calls `channel.publish` and resolves immediately; **no publisher confirms**, no `mandatory` handling, no return-check.
- `RabbitMQClient.consume`: asserts durable queue, binds keys, registers callback. Manual ack occurs only after async handler resolves. On JSON parse or handler error: `nack(message, false, false)` — **no requeue and no DLX/DLQ/retry**, so failed messages are dropped.
- No prefetch/QoS setting; many unacked deliveries may be in flight.
- No runtime schema validation of incoming payloads; no event version field; no consumer inbox/eventId dedupe.
- Wallet domain idempotency prevents double settlement on duplicate events, but notification-service has **no idempotency** and will resend email on duplicate delivery.
- Auth, wallet purchase, and prompt-enhance events are published **directly** outside DB transactions/outbox. Only normal generation terminal events use outbox.

### Transactional outbox (scope and mechanics)

- **Scope:** only `generation-worker` for normal `kind === "generation"` terminal events.
- `finalizeCompleted` / `finalizeFailed` in `apps/generation-worker/src/modules/generate/finalize.ts`: one Prisma transaction does CAS job status update, message/session updates, and inserts `GenerationOutbox` row with unique `jobId` and event `id`.
- `ensureTerminalEvent`: for an already `captured` job missing an outbox row, if its assistant message is `completed` and has `imageUrl`, inserts a completed outbox row; catches `P2002` unique race and returns false. It is not a general sweeper and cannot reconstruct failed/enhance events.
- `relayOutbox` (`apps/generation-worker/src/lib/outbox.ts`):
  - `findMany` up to 50 rows where `publishedAt: null` ordered by `createdAt asc`.
  - Publishes each, then updates `publishedAt`/clears `lastError`; on error increments `attempts` and stores `lastError`.
  - Warns after 20 attempts but continues retrying forever; no max attempts/DLQ/replay/pruning.
  - **No row lock/claim**; immediate `tryRelayOutbox` calls from worker paths can overlap scheduled ticks or other worker instances → duplicate publishes possible.
  - `startOutboxRelay` ticks immediately then every `OUTBOX_RELAY_INTERVAL_MS` (default 5000 ms), with an in-process `running` guard and `timer.unref()`; immediate relays bypass that guard.
  - Because publish is unconfirmed, marking `publishedAt` after `publish` resolves can still lose an event on broker failure even though DB says published.

---

## 7. BullMQ / Redis background jobs

- Queue name: `image-generation` (`apps/generation-worker/src/queue/generation.queue.ts`).
- Job payload (`GenerationJobPayload`): `{ jobId, userId, email, name, role, correlationId }`.
- Queue defaults: `attempts: 3`, exponential backoff `delay: 2000`, `removeOnComplete: { count: 200 }`, `removeOnFail: { count: 500 }`.
- `enqueueGenerationJob` adds job with `jobId: payload.jobId` (stable = `GenerationJob.id`) for duplicate-enqueue protection.
- Worker (`startGenerationWorker`): new `Worker` on same queue with `concurrency: 2`; logs attempt/correlation; calls `generateService.processQueuedJob(job.data)`.
- On `failed` event: computes `exhausted = attemptsMade >= attempts`. If exhausted and `job.data` exists, calls `void generateService.finalizeJobFailure(job.data, message).catch(log)` — **fire-and-forget, not awaited**.
- `Redis` connection: `createRedisConnection` (ioredis); `index.ts` uses one Queue connection and a separate Worker connection (comment cites BullMQ recommendation).
- `processQueuedJob` skips terminal jobs; if job is `captured`, tries `ensureTerminalEvent` + relay, then returns.
- `processQueuedJob` rethrows errors during attempts so BullMQ retries. On success: provider or fake-image path → S3 `uploadBuffer` → build completed event → `finalizeCompleted` in DB transaction → `tryRelayOutbox()` best-effort (relay failure is swallowed because row is durable).
- `FAKE_IMAGE_GENERATION=true` uses in-code 1x1 PNG, uploads to S3 if configured, otherwise placeholder URL; generates fake interaction ID. Dev/test convenience only.
- `generation-worker` graceful shutdown on SIGINT/SIGTERM: stop relay, close Worker, close Queue, quit queue Redis, close Fastify, close RabbitMQ, disconnect Prisma.

---

## 8. End-to-end workflows

### 8.1 Auth / OTP / registration

1. `POST /api/signup` → gateway proxies to auth-service.
2. `signup` validates name (>=2 chars), email regex, password (>=6 chars); `createPendingUser` hashes password with bcryptjs; generates 6-digit OTP (`randomInt(100000, 1000000)`), stores hashed OTP with expiry (`OTP_TTL_MINUTES`); publishes `auth.otp_requested` directly; notification sends OTP email. DB commit and publish are not atomic.
3. `POST /api/verify-otp`: finds user, rejects already verified (`409`), verifies active unconsumed unexpired OTP, marks user verified, creates JWT, publishes `user.registered` directly. Wallet consumes event and credits welcome bonus (`welcome_bonus:{userId}`); notification sends welcome email.
4. Admin registration (`/api/admin/register`) verifies invite secret, creates verified admin, returns JWT, and also publishes `user.registered` (so admin triggers wallet bonus/welcome email too).
5. Login returns JWT; no event.
6. Gateway verifies JWT for protected routes; admin role required for admin routes.

### 8.2 Generation happy path

Sequence summary:

1. Frontend `POST /api/generate` → gateway (JWT; forwards `Idempotency-Key`, `X-Correlation-Id`) → generation-worker `/api/generate`.
2. `parseGenerateBody` validates body; `GenerateService.generate` loads model and requires visible + supported aspect ratio/resolution.
3. Resolves session: if `sessionId`, verifies ownership + active; otherwise `ensureSession` reuses/collapses empty active sessions.
4. `isFirstTurn = !session.latestInteractionId`; builds provider input via `resolveUserText` + `resolveProviderInput` (first turn base+prefs vs follow-up user text); preferences JSON stamped with `_catalogVersion`.
5. Calls wallet `POST /api/wallet/quote` (`generation`) for fixed configured cost.
6. Persists user message (`providerInput`, prefs, refs), assistant message (`queued`), `GenerationJob(kind=generation, status=created, idempotencyKey)`.
7. Calls wallet `POST /api/wallet/reserve` (`jobId` = job ID); updates job `reserved`, then `processing`, assistant `processing`.
8. Enqueues BullMQ job with payload (jobId=job.id etc.); returns 202 with session/messages/job (`billing: "reserved_then_capture_via_event"`).
9. Worker later processes job:
   - loads job/messages/model/session; validates job kind/session/message/providerInput/ratio/resolution;
   - resolves reference images (up to 14 S3 downloads → base64);
   - calls `createImageProvider(model.provider, keys)`; Gemini adapter calls Interactions API with `previousInteractionId` from session for follow-up;
   - uploads first returned image to S3 under generated folder; uses assistant message ID as object ID;
   - builds `generation.completed` event with image URL, email/name, `kind: "generation"`;
   - `finalizeCompleted` transaction: CAS job nonterminal → captured, assistant completed with image/meta/interactionId, session pointers updated (`latestMessageId`, `latestAssistantMessageId`, `latestInteractionId`), outbox row inserted;
   - `tryRelayOutbox` publishes `generation.completed`.
10. RabbitMQ fans out: wallet-service consumes and calls `captureCoins` (`capture:{jobId}`, reservedCoins decremented, transaction recorded); notification consumes and sends generation email only when `kind === "generation"`.
11. Frontend polls `/api/jobs/:jobId` and session messages until job status is terminal (`captured|failed|released`); after terminal it refreshes wallet. There is no WebSocket/push channel; polling is client-driven.

### 8.3 Generation failure / compensation

- If `wallet.reserve` succeeds but `updateJobStatus("reserved")` throws, catch marks assistant/job failed but **does not release the already-reserved coins** (gap).
- If BullMQ enqueue throws: marks assistant/job failed; calls synchronous wallet release; updates job to `released` on success. If sync release fails, logs and leaves coins reserved / job failed.
- Worker retries failed attempts; after attempts exhausted, worker `failed` listener invokes `finalizeJobFailure` unawaited:
  - If assistant is already `completed` with `imageUrl` (delivered image): route to `finalizeCompleted` (capture, not refund) — "delivered image wins" test coverage.
  - Otherwise `finalizeFailed` in transaction: job nonterminal → `failed`, assistant non-completed → `failed`, insert `generation.failed` outbox row; relay publishes; wallet consumes `generation.failed` and calls idempotent `releaseCoins` (`release:{jobId}` moved reserved → balance); notification skips non-generation kinds by handler check.
- Note: event-driven wallet release does not update generation DB job status from `failed` to `released`; only enqueue-error compensation attempts status `released`.
- No periodic stale nonterminal job/reservation sweeper exists. `finalizeJobFailure` fire-and-forget crash can leave job/reservation stranded.

### 8.4 Prompt enhancement

- Frontend `POST /api/enhance-prompt` → gateway → worker.
- `EnhanceService.enhancePrompt`:
  - quote wallet (`kind: prompt_enhance`);
  - creates `GenerationJob(kind=prompt_enhance, idempotencyKey)`;
  - reserves coins, updates job reserved; sets processing;
  - synchronously calls OpenAI `PromptEnhancer` (`chat.completions.create` with `PROMPT_ENHANCE_SYSTEM`; model from `OPENAI_ENHANCE_MODEL`, default `gpt-5-mini`);
  - **publishes `generation.completed` directly before updating DB job status to `captured`**;
  - updates job captured and returns promise result.
- On error: marks job failed and attempts to publish `generation.failed`; if that publish also throws, attempts synchronous wallet release + marks `released`. Wallet first-terminal conflict rules prevent double settlement, but a failure after completed publish can emit both terminal events; job DB may say failed while coins were captured. No outbox for enhance.
- If `OPENAI_API_KEY` is unset, worker doesn't create EnhanceService; route returns 503 "OPENAI_API_KEY is not configured". `PromptEnhancer` throws if key missing. Notification handlers ignore `kind !== "generation"`.
- OpenAI image adapter (`providers/openai/openai.image-adapter.ts`) is a placeholder that throws 501; prompt enhancement is the only implemented OpenAI feature.

### 8.5 Stripe checkout / purchase / webhook

1. Frontend `POST /api/wallet/checkout` (auth) → gateway → wallet `startCheckout`: finds active package; `getOrCreateStripeCustomer` (check DB mapping else `stripe.customers.create`, insert mapping); `stripe.checkout.sessions.create` with line item/package price and metadata (`userId`, `email`, `name`, `packageId`, `packageName`, `coins`); stores pending `CheckoutSession`; returns session ID + checkout URL.
2. User completes hosted checkout; Stripe POSTs directly to `/webhooks/stripe` on wallet-service (not gateway). Route registered in isolated nested Fastify scope with raw `Buffer` JSON content parser. Requires non-empty `Stripe-Signature`; `handleStripeWebhook` verifies via `stripe.webhooks.constructEvent(rawBody, signature, secret)`; invalid → 400.
3. Handled event types:
   - `checkout.session.completed` → derive identity from metadata/fallback customer details; `stripePaymentId` = `payment_intent` string or `session.id`; `creditPurchase` (`purchase:{stripePaymentId}`, unique `stripePaymentId`) transaction credits wallet; mark `CheckoutSession` completed (updateMany where session id, status not completed); only if `credited === true` publish `wallet.purchase_completed`; if already credited (`credited:false`) method logs idempotent and returns **without publishing**.
   - `checkout.session.expired` / `checkout.session.async_payment_failed` → updateMany pending checkout row to `expired`/`failed`; if `count === 0` return; else publish `wallet.purchase_failed`.
   - other event types ignored/debug logged.
4. Failure/consistency gaps:
   - Credit, mark completed, publish are separate operations. If publish fails after credit, Stripe retry sees existing transaction → `credited:false` → returns before publish, so receipt event is lost absent manual recovery.
   - If credit succeeds but `markCheckoutCompleted` fails, retry also hits `credited:false` path and doesn't republish.
   - Failure/expired publish failure after status update is similarly unrecoverable.
   - No refunds/disputes/chargeback handling found in webhook switch. No dedicated webhook Vitest found.

### 8.6 Notification delivery

- Six handlers: `otp-requested`, `user-registered` (welcome), `purchase-completed`, `purchase-failed`, `generation-completed`, `generation-failed`.
- `MailService` wraps Nodemailer; startup calls `rabbitmq.connect()`, `mail.verify()`, then consumer; SMTP verification failure exits process. Handler completion → manual RabbitMQ ack; any throw (including SMTP) → `nack(false,false)` → dropped with no retry. Duplicate events → duplicate emails. No DB persistence/outbox/inbox despite unused `DATABASE_URL` config.

### 8.7 Session behavior

`apps/generation-worker/src/modules/sessions/session.service.ts`:

- Defaults: title `"New session"`, category `"default"`.
- `ensureSession`: finds all empty active sessions for user (`messages: { none: {} }`), keeps the oldest by `createdAt asc` and deletes extras, updates title/category if provided, returns `{ session, reused: true }`; if none, creates a new active session. Used for silent default-session bootstrap / `generate` without `sessionId`.
- Session list supports status/pinned filters, limit clamp 1..100, offset, ordering pinned desc + updatedAt desc.
- `deleteSessionForUser` hard-deletes session (messages/jobs relations configured with FK behavior per schema); ownership checked by `findSessionByIdForUser`.

---

## 9. AI generation pipeline and S3 details

### Prompt system

- `apps/generation-worker/src/prompts/index.ts` — registry of system prompts (`generation_base`, `prompt_enhance`), `getSystemPrompt`, `listSystemPrompts`.
- `generation-base.ts` — base system prompt content; `prompt-enhance.ts` — prompt-enhance system prompt; `types.ts` — prompt/preference types.
- `build-generation-prompt.ts`:
  - `isTextEnabled`: true only for `true` or `"Yes"`.
  - `buildFinalGenerationPrompt`: base system + "Main objective (highest priority)" + user prompt + prefs block.
  - `buildPreferencesBlock`: includes niche/mood/visualStyle; primary color as **accent with explicit do-not-wash rule**; background/lighting/composition/faceEmphasis; if text enabled includes overlay rules/style/exact text content, else explicit "do not include any overlay text."
  - `resolveProviderInput`: first turn → full assembled prompt; later turns → trimmed user text only.
  - `resolveUserText`: returns trimmed `enhancedPrompt` only if `usedEnhancedPrompt && enhancedPrompt`; else trimmed `originalPrompt`.
- `preference-catalog.ts`:
  - `PREFERENCE_CATALOG_VERSION = 1`.
  - Single-select fields: `niche`, `mood`, `visualStyle`, `primaryColor`, `backgroundStyle`, `lighting`, `composition`, `faceEmphasis`, `includeText` (boolean Yes/No), `textStyle` (depends includeText Yes), `textContent` (depends includeText Yes); dynamic selectors `model`, `aspectRatio`, `resolution`.
  - `getPreferenceOptions`, `getPromptEmbeddedPreferenceIds`.
- Validation (`generate.validation.ts`):
  - `parseGenerateBody`: requires non-empty `originalPrompt` (fallback alias `prompt`), max 4000 chars; `modelId` UUID; required aspect ratio (alias `aspectRatio`) and resolution (alias `resolution`); optional `sessionId` UUID; `enhancedPrompt` string/null; `usedEnhancedPrompt` boolean (implicitly true if enhancedPrompt given); optional string arrays `referenceImageUrls`/`referenceTemplateIds`.
  - Preference fields validated as non-empty strings and checked against catalog options via `assertSelectOption`; `includeText` boolean or Yes/No; strips `textStyle`/`textContent` if text not enabled.
  - In service, model must exist and be `visible`, and requested aspect/resolution must be in model's supported arrays.

### Providers

- Interface/type definitions: `apps/generation-worker/src/providers/types.ts`:
  - `ImageGenerateRequest`: model, input, aspectRatio, resolution, optional mimeType, previousInteractionId, referenceImages `{url?, base64?, mimeType?}[]`.
  - result `{ interactionId?, images: {buffer, mimeType, width?, height?}[], raw? }`.
- `providers/index.ts` (`createImageProvider`):
  - `gemini` requires `GEMINI_API_KEY`, constructs `GeminiImageAdapter(createGeminiClient(key))`.
  - `openai` returns `OpenAIImageAdapter()` (throws 501 placeholder).
  - unsupported provider → validation error.
- Gemini (`providers/gemini/gemini.image-adapter.ts`):
  - `client.interactions.create({ model, input, previous_interaction_id?, response_format: { type: "image", mime_type, aspect_ratio, image_size } } as never)`; note snake_case wire fields.
  - `buildInteractionInput`: plain text if no refs; multimodal parts `[text, image...]` when refs exist; prefers `base64` data with `mime_type`, else `uri` for public URL; throws 400 if a ref has neither.
  - `extractImages`: reads `output_image` convenience and `outputs` array; `parseImageBlock` handles `data`/`b64_json`/`base64` and nested `.image`; dedupes by mime + length + first 16 bytes hex.
  - Missing image raises `INTERNAL_ERROR` 502; provider errors wrapped as 502 unless already `AppError`.
- OpenAI prompt enhancer: `providers/openai/prompt-enhancer.ts` + `openai.client.ts`; default model `gpt-5-mini` via `OPENAI_ENHANCE_MODEL`; synchronous call in HTTP path.
- Worker startup: if `OPENAI_API_KEY` set creates `EnhanceService`, else logs warning and enhance route returns 503. If `AWS_S3_BUCKET` set creates `S3StorageService` + `UploadService`, else logs warning and upload routes not registered; real generation requires storage and returns 503 without it.
- Reference image limit: `MAX_REFERENCE_IMAGES = 14` in `generate.service.ts` (Gemini limit); `resolveReferenceImages` slices URLs, throws 503 if storage missing, downloads each S3 object to base64 via `storage.getObjectBase64`.

### S3 storage and uploads

- Config (`generation-worker/src/config.ts`): `AWS_REGION` default `us-east-1`; optional `AWS_S3_BUCKET`; optional `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` (instance/profile role supported comment); optional `AWS_S3_PUBLIC_BASE_URL`; `S3StorageService.getPublicUrl` uses configured CDN/base or virtual-hosted S3 URL.
- `storage/keys.ts`: deterministic object key builder (folder/user/session/objectId/extension) and base64/MIME helpers.
- `S3StorageService` methods:
  - `getPublicUrl(key)`, `extractKeyFromUrl(urlOrKey)` (handles CDN base path, virtual-hosted bucket domain, path-style S3 URLs), `resolveKey`.
  - `uploadBuffer`, `uploadBase64`, `getObjectBuffer`, `getObjectBase64` (returns data, mimeType, dataUri, key, size), `deleteObject`, `exists`.
  - `createPresignedUploadUrl` (PUT, default expiry 900 s) and `createPresignedDownloadUrl` (GET, default 900 s) exist on service; **end-to-end route usage was not found/verified** — do not claim client direct-upload flow without checking current routes.
- `UploadService` (`modules/uploads/upload.service.ts`):
  - Allowed MIME normalized: `image/jpeg`, `image/jpg`, `image/png`, `image/webp`, `image/gif`; rejects other types.
  - Rejects empty buffer and > `10 * 1024 * 1024` bytes; sanitizes filename metadata; uploads references under `references/`, templates under `templates/`.
  - Worker `app.ts` Fastify multipart limits 10 MB / 1 file; bodyLimit 12 MB; gateway multipart limits same 10 MB / 1 file; gateway JSON bodyLimit 2 MB.
- No S3/MinIO in local Compose; bucket policy/IAM/lifecycle/malware scanning unverified/absent.
- Generated images key path uses `folder: "generated"`, `userId`, `sessionId`, `objectId: assistantMessage.id`.
- `FAKE_IMAGE_GENERATION` path bypasses real provider; placeholder URL only if S3 storage is absent.

### Manual golden-set eval

- Standalone package `packages/eval-runner` (`@thumbcraft/eval-runner`) replaces the legacy `apps/generation-worker/scripts/eval-golden.ts` and `infra/scripts/pack-eval-proof.mjs` (those files were removed after the audit baseline; audits still describe the baseline). `evals/README.md` documents the workflow.
- Explicit **not part of CI**; unit tests are pure (no live services/DB/providers). Live runs require local stack + gateway + generation-worker storage/provider config, cost coins/money, and call the **public generation API through the gateway**, not the Gemini adapter directly.
- `evals/dataset.json` manifest + `evals/cases/*.json` (sorted by filename, Zod-validated). Cases cover first-turn full preferences, no text, exact overlay text + face emphasis, gaming extremes, 1:1, 9:16, accent-not-wash, enhanced-prompt path, follow-up (`continueFrom`), reference-image fixture, composition/lighting/background, anime, 3D render/education. Each case has `validation` rules and optional `manualReview.notes`; there are no hardcoded cases.
- Runner auth precedence: `EVAL_AUTH_TOKEN` → `EVAL_EMAIL`+`EVAL_PASSWORD` login → bootstrap via `/api/signup` + MailHog OTP; `EVAL_ALLOW_BOOTSTRAP=true` permits extra accounts when coins run out. Reference fixtures upload through `POST /api/uploads/reference` then pass as `referenceImageUrls`. Models resolve from `GET /api/models` by `providerModelId` (visible only) or `--model-id`/`EVAL_MODEL_ID` override.
- Execution plan auto-runs `continueFrom` ancestors; only targeted cases count toward pass rate. Account allocation uses wallet quote/reserve per case family. Failures are isolated per case; prerequisite failure blocks dependents (`dependency` failure).
- Automated validators: `completion_status`, `image_url`, `image_download`, `image_bytes`, `min_file_size`, `image_format` (PNG/JPEG/WebP/GIF decoded in-package), `dimensions`, `aspect_ratio` (per-case tolerance), `latency` (`maxLatencyMs`). `requireImageUrl=false` skips image-dependent checks. No pixel-diff visual quality metric.
- Latency measured from before `POST /api/generate` until terminal job status (`captured`/`failed`/`released`) via `GET /api/jobs/:jobId` polling with configurable interval/timeout/max consecutive transient errors. Run layout: `evals/results/<runId>/{run.json,summary.json,summary.md,reviews.json,inputs/...,results/<caseId>.json,images/<caseId>.<ext>}`.
- Reports: totals/pass %/per-case failure reasons, latency attempted+passed stats (min/avg/P50/P90/P95/max), image/local/S3 refs. Manual review dimensions: `promptAdherence`, `composition`, `visualQuality`, `textAccuracy`, `faceEmphasis`, `overallSuitability` (1-5 or `na`), verdict `pass`/`fail`; recording review updates summaries but never changes automated results.
- Proof pack (`pnpm eval:pack [runId]`) creates `evals/proof-packs/thumbcraft-eval-<runId>/` + sibling `.zip`: `README.md`, `manifest.json`, `run.json`, summaries, `reviews.json` if present, `cases/<caseId>/{case.json,result.json,review.json,image.<ext>,reference.<ext>}`. Pure-Node ZIP writer; no extra production deps.
- Eval coverage is structural/automated plus separate manual visual review; no stored reference PNG diffing. Proof packs are evidence of manual evaluation, not runtime proof of production quality.
- Legacy artifacts may still exist on disk under `evals/results/` and `evals/proof-packs/` from before the rewrite; current `listRunItems` ignores directories lacking valid `run.json`.

---

## 10. Wallet ledger semantics and consistency rules

Config defaults (`apps/wallet-service/src/config.ts`): `WELCOME_BONUS_COINS=50`, `PROMPT_ENHANCE_COIN_COST=1`, `GENERATION_COIN_COST=5`; `STRIPE_SUCCESS_URL`/`STRIPE_CANCEL_URL` default local frontend confirm pages.

### Idempotency keys and transaction semantics

| Operation | Function | Key / unique guard | Behavior |
|---|---|---|---|
| Reserve | `reserveCoins(prisma, { userId, jobId, amount })` | `reserve:{jobId}` + unique `idempotencyKey` | Existing key: checks userId ownership, returns existing amount + idempotent true. Else transaction: upsert wallet, reject if `balanceCoins < amount` with `INSUFFICIENT_FUNDS` 402, decrement balance/increment reserved, insert `reserve` transaction. Unique race catch re-reads existing. Amount positive integer, jobId UUID validated. |
| Capture | `captureCoins(prisma, { userId, jobId })` | `capture:{jobId}`, checks opposing `release:{jobId}` | Existing capture: idempotent true. Existing release: throws `CONFLICT` 409. Missing reserve: 404. Ownership checked. Transaction checks reservedCoins >= reserve.amount, decrements reservedCoins, inserts capture tx. |
| Release | `releaseCoins(prisma, { userId, jobId })` | `release:{jobId}`, checks opposing `capture:{jobId}` | Existing release: idempotent true. Existing capture: `CONFLICT` 409. Missing reserve: no-op `{amount:0, idempotent:true}`. Ownership checked. Transaction checks reservedCoins, increments balance/increments? actually decrements reserved, inserts release tx. |
| Welcome bonus | `creditWelcomeBonus(prisma, userId, coins)` | `welcome_bonus:{userId}` | Returns if key exists; transaction upserts wallet increment/create + transaction row. Triggered by `user.registered` consumer. |
| Purchase credit | `creditPurchase(prisma, { userId, coins, packageId, stripePaymentId })` | unique `stripePaymentId` + `purchase:{stripePaymentId}` | If transaction with stripePaymentId exists returns `{credited:false}` (idempotent). Else transaction upserts wallet increment/create + `purchase` tx. |
| Quote | `quoteCoins(kind, costs)` | — | Fixed configured cost for `generation` or `prompt_enhance`; invalid kind validation error. |
| Get/create wallet | `getOrCreateWallet` / `getWallet` | wallet userId unique | `getOrCreateWallet` find-then-create (no race handling); `getWallet` 404 if absent. |

- Ledger transaction is **local wallet DB only**; no cross-service transaction. Job intake persists messages/job before reserve; reserve and enqueue are separate operations.
- Consumer handlers (`wallet-service/src/handlers/`): `user.registered` → `creditWelcomeBonus`; `generation.completed` → `captureCoins`; `generation.failed` → `releaseCoins`. `generation-billing.handler.test.ts` covers capture/release dispatch (with mocked or real Prisma? tests use test setup real DB/fakes; inspect file if needed).
- Failure-handling gaps to remember: direct non-atomic event publishes (purchase/auth/enhance), RabbitMQ drops failed handlers, no publisher confirms, no reservation sweeper, create-wallet race.

---

## 11. Shared platform concerns, config, and logging

### Shared packages

- `@platform/config`: calls `dotenv.config()` at module import, exports `loadConfig<T>(schema, env?)` using `safeParse` and throws `Invalid environment configuration: {fieldErrors}`; `baseServiceSchema` with `NODE_ENV` enum development/test/production (default development), `PORT` coerce positive int default 3000, `LOG_LEVEL` enum fatal/error/warn/info/debug/trace default info; re-exports `z`.
- `@platform/errors`: `AppError` carries `code`, `message`, `statusCode`, optional details. Check exact class if modifying.
- `@platform/logger`: `createLogger({ service, level })` returns Pino logger.
- `@platform/messaging-contract`: constants/types listed above; exchange `platform.events`, queues `wallet.events`, `generation.worker`, `notification.events`.
- `@platform/rabbitmq-client`: `RabbitMQClient` constructor `{ url }`; `connect`, `publish`, `consume`, `close`.

### Typical environment variables (by config modules; inspect per-service `config.ts` before changing)

- Common: `NODE_ENV`, `PORT`, `LOG_LEVEL`, `SERVICE_NAME`.
- Auth: `DATABASE_URL`, `RABBITMQ_URL`, `JWT_SECRET`, `ADMIN_INVITE_SECRET`, OTP TTL/config (inspect `apps/auth-service/src/config.ts`).
- Wallet: `DATABASE_URL`, `RABBITMQ_URL`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_SUCCESS_URL`, `STRIPE_CANCEL_URL`, `WELCOME_BONUS_COINS`, `PROMPT_ENHANCE_COIN_COST`, `GENERATION_COIN_COST`.
- Worker: `DATABASE_URL`, `RABBITMQ_URL`, `REDIS_URL`, `WALLET_SERVICE_URL`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `OPENAI_ENHANCE_MODEL`, `AWS_REGION`, `AWS_S3_BUCKET`, optional AWS credentials, `AWS_S3_PUBLIC_BASE_URL`, `FAKE_IMAGE_GENERATION`, `OUTBOX_RELAY_INTERVAL_MS`.
- Gateway: `AUTH_SERVICE_URL`, `WALLET_SERVICE_URL`, `GENERATION_WORKER_URL`, `RABBITMQ_URL` (unused), `JWT_SECRET`.
- Notification: `DATABASE_URL` (required by schema but unused), `RABBITMQ_URL`, `MAIL_HOST`, `MAIL_PORT`, `MAIL_USER`, `MAIL_PASSWORD`, `MAIL_FROM`.
- Frontend: `VITE_API_BASE_URL` (default gateway localhost:3000) via Vite env; Axios 120s timeout; auth interceptor attaches Bearer token.

### Correlation and logging

- Gateway onRequest: accepts incoming `X-Correlation-Id` non-empty else `randomUUID`; downstream headers include it.
- Worker app onRequest: accepts `x-correlation-id` else generates UUID; logs/passes to WalletClient and event builders.
- Wallet app/wallet routes onRequest: similar correlation ID handling.
- `buildGenerationCompletedEvent` / `buildGenerationFailedEvent` in `generation-worker/src/lib/events.ts` construct envelope with `eventId = randomUUID()`? Check before modifying exact callers; tests rely on stable event identity and outbox IDs.
- No distributed tracing/metrics/OpenTelemetry found. `X-Correlation-Id` is the main cross-hop correlation mechanism.

---

## 12. Tests, test databases, and evaluation commands

### Test setup

- `infra/scripts/ensure-test-databases.mjs`: creates `wallet_test` and `generation_test` if missing using admin URL default `postgresql://thumbcraft:thumbcraft@localhost:5432/postgres`; runs `prisma migrate deploy` in each app with test `DATABASE_URL`; run via `pnpm test:prepare`.
- `wallet-service/src/test/setup.ts` and `generation-worker/src/test/setup.ts`: Prisma client pointed at test DB; truncates tables between tests (inspect setup before modifying tables/schemas).
- `generation-worker/src/test/fakes.ts`: `createFakeQueue`, `createFakeRabbitmq`, `createFakeWallet`, `createSilentLogger`; `fixtures.ts`: `seedVisibleModel`, `generateBody`, `testUser`.
- Gateway tests use Fastify `app.inject` with `vi.stubGlobal("fetch")` (or similar helper) and `createTestGatewayApp`, `signTestJwt`, `testGatewayConfig` from `apps/api-gateway/src/test/helpers.ts`.

### Existing tests (24 Vitest `it(...)` cases found in static inspection; not executed during audit)

- `apps/wallet-service/src/services/wallet.service.test.ts` (6): reserve balance→reserved; reject insufficient balance; capture once/idempotent; release; reject capture-after-release and release-after-capture; release with no reserve no-op. Uses real Postgres test DB.
- `apps/wallet-service/src/handlers/generation-billing.handler.test.ts` (2): captures on `generation.completed`; releases on `generation.failed`.
- `apps/generation-worker/src/modules/generate/generate.service.test.ts` (12): happy path messages/reserve/enqueue/processing; idempotency prevents duplicate job/reserve; insufficient funds marks failed/no enqueue; fake worker success captures job; finalizer publishes failed; keeps failure event pending on publish failure; retry after publish failure finalizes instead of stranding; publish failure on last attempt does not refund delivered image; failed job skipped on redelivery; double finalize publishes once; relay publishes pending; relay retries after publish failure. Uses real `generation_test` Prisma + fakes for queue/wallet/Rabbit.
- `apps/generation-worker/src/app.generate.inject.test.ts` (2): 202 creates reserved/enqueued work; 401 without trusted user headers.
- `apps/api-gateway/src/routes/generations.proxy.test.ts` (2): missing JWT 401; forwards `X-Correlation-Id` and `Idempotency-Key` to worker.
- **No tests found** for auth-service, notification-service, Stripe webhook route, upload/S3, real RabbitMQ/BullMQ integration, full HTTP→queue→provider e2e, or frontend. No CI workflow (`.github` workflows) found.

### Eval commands

- Root scripts forward to `@thumbcraft/eval-runner`: `pnpm eval:golden` (`run`), `pnpm eval:case <caseId>`, `pnpm eval:pack [runId]`, `pnpm eval:report [runId]` (`--list`, `--json`), `pnpm eval:review <runId> <caseId>` (non-interactive flags or TTY prompts).
- Live run prerequisites: local infra + gateway/auth/wallet/generation-worker/notification + storage/provider keys + MailHog for bootstrap. Outputs `evals/results/<runId>/` and proof packs in `evals/proof-packs/` (both gitignored). Exit codes: `0` success, `1` failures/runtime/config error, `2` CLI usage error.
- Eval-runner unit tests are pure (`pnpm --filter @thumbcraft/eval-runner test`); explicitly **not CI** for live runs, paid provider calls, manual review separate from automated checks.

---

## 13. Infrastructure and deployment status

- `docker-compose.yml` services: `postgres` (`postgres:16-alpine`, user/password `thumbcraft`, port 5432, healthcheck, init SQL mount), `rabbitmq` (`rabbitmq:3.13-management-alpine`, ports 5672/15672, guest/guest, healthcheck), `redis` (`redis:7-alpine`, port 6379, healthcheck), `mailhog` (ports 1025/8025, no healthcheck). Postgres volume `postgres_data`.
- Application service definitions in Compose are **commented out** (`# api-gateway` example only). Compose brings up infrastructure only.
- `infra/docker/Dockerfile.template`: generic multi-stage Node 22 Alpine template with placeholder `apps/<service-name>` and `@thumbcraft/<service-name>`; not instantiated as per-service Dockerfiles and not wired in Compose.
- `infra/k8s/` contains only `.gitkeep`; no Kubernetes manifests/Helm/IaC found.
- No GitHub Actions or other CI pipeline config found.
- Static local URLs default in configs (e.g., backend localhost ports, wallet service URL, Stripe success/cancel localhost frontend URLs); no service discovery/secret manager/observability stack.
- This is local-dev scaffolding; production deployment topology is **unverified / not implemented in repo**.

---

## 14. Known gaps, technical debt, and agent guardrails

### Critical/High-priority hazards to preserve in your reasoning

1. **RabbitMQ failures are dropped:** `nack(message, false, false)` with no requeue/DLX/DLQ; no prefetch; no consumer dedupe; no publisher confirms (regular `Channel`); publish resolution is not broker confirmation.
2. **Outbox only covers normal generation terminal events:** auth OTP/registered, Stripe purchase events, and prompt-enhance events publish directly outside DB transaction/outbox. Outbox relay lacks row claims/locks (duplicate publishes possible across immediate/timer/multi-instance), no confirms, no max-attempt DLQ/replay/pruning. Immediate `tryRelayOutbox` overlaps scheduled tick; `startOutboxRelay` only has in-process `running` guard.
3. **Stranded wallet reservations / incomplete failure recovery:** reserve happens before enqueue; crash/failure after reserve or after status update can leave reserved coins with no release; `finalizeJobFailure` is called via `void` in worker failed listener; no stale job/reservation sweeper; event-driven wallet release leaves generation job status `failed` (not `released`). `ensureSession` / job status / reservation consistency across crashes is not guaranteed.
4. **Prompt-enhance consistency bug risk:** publishes `generation.completed` before setting job `captured`; if DB update then fails, catch sets failed and attempts `generation.failed` (both terminal events possible; wallet first-wins conflict prevents double settlement, but DB/event state can diverge). No outbox.
5. **Trusted header security boundary:** wallet/worker authenticate solely via `X-User-*`; auth-service prefers those headers over JWT; shared static `JWT_SECRET` gateway/auth; plain equality admin invite; local RabbitMQ guest/guest; OTP and PII (email/name) are included in RabbitMQ event payloads; no rate limiting/brute-force lockout/refresh-token/revocation found. Safe only with network isolation not enforced in repo.
6. **Notification unreliability:** SMTP failure throws → RabbitMQ drop; no retry/DLQ/dedupe/persisted log; duplicate events duplicate emails; startup exits if `mail.verify()` fails; `DATABASE_URL` required by config but no DB use; not included in Compose/gateway health.
7. **Stripe event publication gaps:** credit purchase → mark checkout completed → publish receipt are separate; retries after credit take `credited:false` path and return before publishing; failure/expired path only publishes when pending row updated; no outbox; no refund/dispute handling found; no webhook tests found.
8. **Gateway resilience/operations gaps:** no upstream timeout/retry/circuit breaker/rate limit; `/health` always top-level `"ok"` even when dependencies unavailable and omits notification; dead `/api/history*` proxies; unused gateway RabbitMQ config/deps; CORS `origin:true`.
9. **Unused/configured surfaces:** `generation.requested` / `generation.worker` queue binding no publisher/consumer; `notification_db` and notification `DATABASE_URL` unused; gateway RabbitMQ unused; OpenAI image adapter placeholder throws 501; presigned upload/download methods on `S3StorageService` not confirmed wired to routes.
10. **Deployment immaturity:** Compose infra only, app blocks commented, generic Dockerfile template only, empty `infra/k8s`, no CI, static localhost URLs, no service discovery/secret management/observability stack. Do not describe as production-deployed or HA.
11. **Schema/event versioning:** message contract is TS compile-time only; no runtime payload validation/version; consumer handlers cast `event as PlatformEvent<...>`; malformed payload can throw → dropped by nack policy.
12. **Test/coverage gaps:** no auth/notification/Stripe/upload tests, no real broker/queue/S3 integration, no CI, manual paid eval separate from tests. `pnpm test` relies on local Postgres test DB setup (`pnpm test:prepare`).

### Patterns to avoid claiming

- Do **not** say: "production-grade", "horizontally scalable", "highly available", "event-sourced", "CQRS", "formal Saga", "distributed transactions", "exactly-once delivery", "outbox for all events", "Kubernetes deployment", "CI/CD implemented", "benchmarked accuracy/latency", "multi-provider AI generation" (only Gemini works for image gen).
- Do **not** infer features from dependencies alone (e.g., gateway RabbitMQ deps, notification DATABASE_URL, OpenAI SDK present for image gen) — inspect wiring.
- Do **not** treat `README.md` or plan docs as proof of implemented behavior; audits found discrepancies (e.g., dead routes, unused topology, docs references).
- Do **not** edit audit documents when implementing code unless asked; they reflect the baseline commit unless intentionally refreshed.

---

## 15. Fast file map (where to look)

### Root / platform

- Build/scripts: `package.json`, `pnpm-workspace.yaml`, `turbo.json`, `tsconfig.base.json`.
- Local infra: `docker-compose.yml`, `infra/scripts/init-databases.sql`, `infra/scripts/bootstrap-rabbitmq.mjs`, `infra/scripts/ensure-test-databases.mjs`, `infra/scripts/kill-dev-ports.mjs`, `infra/docker/Dockerfile.template`.
- Shared libs: `packages/config/src/index.ts`, `packages/errors/src/index.ts`, `packages/logger/src/index.ts`, `packages/messaging-contract/src/index.ts`, `packages/rabbitmq-client/src/index.ts`.
- Eval runner: `packages/eval-runner/package.json`, `packages/eval-runner/README.md`, `packages/eval-runner/.env.example`, `packages/eval-runner/src/{index,cli,cli-main,cli-args}.ts`, `src/{env,api-client,account-pool,runner}.ts`, `src/{schema,dataset,image,validators,stats,report,store,review,proof-pack,zip,types,version}.ts`, pure tests `src/*.test.ts` + helper `src/test/helpers.ts`.
- Docs/audits: `ARCHITECTURE_AUDIT.md`, `ENGINEERING_AUDIT.md`, this `AGENTS.md`.

### API Gateway (`apps/api-gateway/src`)

- Entry/app: `index.ts`, `app.ts`, `config.ts`, `types.ts`.
- Auth/context: `plugins/auth.ts`, `plugins/error-handler.ts`, `lib/http-client.ts`, `lib/multipart.ts` (if present).
- Routes: `routes/auth.ts`, `wallet.ts`, `models.ts`, `sessions.ts`, `gallery.ts`, `generations.ts`, `enhance.ts`, `health.ts`, `history.ts` (dead proxy), `uploads`? (gateway uploads handled in generations/routes; inspect tree).
- Test: `test/helpers.ts`, `routes/generations.proxy.test.ts`.

### Auth service (`apps/auth-service/src`)

- Entry/config: `index.ts`, `config.ts`, `db/index.ts`, `app.ts` (if exists)/plugins.
- Handlers: `controllers/signup.controller.ts`, `verify-otp.controller.ts`, `login.controller.ts`, `admin-register.controller.ts`, `profile.controller.ts`.
- Services: `services/user.service.ts`, `password.service.ts`, `otp.service.ts`, `token.service.ts`.
- Routes/plugins/schema: `routes/auth.ts`, `plugins/auth.ts`, `plugins/error-handler.ts`, `prisma/schema.prisma`.

### Wallet service (`apps/wallet-service/src`)

- Entry/config: `index.ts`, `config.ts`, `db/index.ts`.
- Services: `services/wallet.service.ts`, `checkout.service.ts`, `webhook.service.ts`, `package.service.ts`, `transaction.service.ts`.
- Controllers/routes: `controllers/wallet.controller.ts`, `billing.controller.ts`, `checkout.controller.ts`, `package.controller.ts`, `transaction.controller.ts`; `routes/wallet.ts`, `routes/webhook.ts`.
- Consumer/handlers: `consumers/wallet-events.consumer.ts`, `handlers/user-registered.handler.ts`, `handlers/generation-billing.handler.ts`, `plugins/auth.ts`.
- Schema/tests: `prisma/schema.prisma`, `services/wallet.service.test.ts`, `handlers/generation-billing.handler.test.ts`, `test/setup.ts`.

### Generation worker (`apps/generation-worker/src`)

- Entry/config/app: `index.ts`, `config.ts`, `app.ts`, `db/index.ts`.
- Generate: `modules/generate/generate.service.ts`, `generate.controller.ts`, `generate.routes.ts`, `generate.validation.ts`, `generate.types.ts`, `finalize.ts`, `lib/events.ts`, `lib/outbox.ts`, `lib/wallet-client.ts`.
- Enhance: `modules/enhance/enhance.service.ts`, `enhance.controller.ts`, `enhance.routes.ts`.
- Queue: `queue/generation.queue.ts`, `queue/generation.worker.ts`, `queue/redis.ts`, `queue/index.ts`.
- Prompts: `prompts/index.ts`, `generation-base.ts`, `prompt-enhance.ts`, `build-generation-prompt.ts`, `preference-catalog.ts`, `types.ts`.
- Providers: `providers/types.ts`, `providers/index.ts`, `providers/gemini/gemini.client.ts`, `gemini.image-adapter.ts`, `providers/openai/openai.client.ts`, `prompt-enhancer.ts`, `openai.image-adapter.ts`.
- Storage/uploads: `storage/s3.service.ts`, `storage/s3.client.ts`, `storage/keys.ts`, `storage/types.ts`, `storage/index.ts`, `modules/uploads/upload.service.ts`, `upload.controller.ts`, `upload.routes.ts`.
- Sessions/messages/jobs/models/gallery/health routes & services: `modules/sessions/*`, `modules/messages/*`, `modules/jobs/*`, `modules/models/*`, `modules/gallery/*`, `modules/health/*`.
- Auth/error plugins: `plugins/auth.ts`, `plugins/error-handler.ts`.
- Schema/tests: `prisma/schema.prisma`, `src/modules/generate/generate.service.test.ts`, `src/app.generate.inject.test.ts`, `src/test/*`, `scripts/test-gemini-image.ts`.

### Notification service (`apps/notification-service/src`)

- Entry/config: `index.ts`, `config.ts`.
- Consumer: `consumers/notification-events.consumer.ts`.
- Handlers: `handlers/otp-requested.handler.ts`, `user-registered.handler.ts`, `purchase-completed.handler.ts`, `purchase-failed.handler.ts`, `generation-completed.handler.ts`, `generation-failed.handler.ts`.
- Mail: `services/mail.service.ts`.

### Frontend relevant paths

- API client: `apps/frontend/src/lib/api-client.ts` (base URL, Bearer interceptor, 120s timeout, endpoint helpers).
- Stores: `apps/frontend/src/stores/chat-store.ts` (polling logic, session/message state), `stores/wallet-store.ts`, `stores/generation-store.ts`.
- Types/components under `apps/frontend/src/types`, `components`, `pages` (not exhaustively audited).

### Eval data

- `evals/README.md`, `evals/dataset.json`, `evals/cases/*.json`, `evals/fixtures/*`, `evals/results/` + `evals/proof-packs/` (generated/gitignored; may contain legacy-layout artifacts).

---

## 16. Practical change checklists for future agents

- **Changing events/topology:** update `packages/messaging-contract` (routing keys/payload types/queues), all publishers/consumers, `infra/scripts/bootstrap-rabbitmq.mjs` bindings, and event builders/handlers. Remember wallet queue binding differs from notification queue binding; `generation.worker`/`generation.requested` is currently dead.
- **Changing generation finalization/outbox:** preserve CAS `NON_TERMINAL` status predicate and same-transaction outbox insert; check `ensureTerminalEvent`, `relayOutbox`, `finalizeJobFailure`, and tests. Do not assume relay guarantees exactly-once; note current row-lock/confirm gaps.
- **Changing queue config/payload:** keep `jobId = GenerationJob.id` semantics; update `GenerationJobPayload`, worker handler, `generate()` enqueue, tests/eval fake queue. Exhausted-retry finalizer is in `generation.worker.ts` failed event via unawaited call.
- **Changing wallet operations/routes:** gateway proxies wallet routes separately; webhook deliberately bypasses gateway and needs raw body. Update Prisma schema/migrations + tests, idempotency keys/conflict semantics, wallet consumer handlers, and status codes.
- **Changing AI prompts/providers/preferences:** update `preference-catalog.ts` + `PREFERENCE_CATALOG_VERSION`, validation, prompt builders, provider adapters, tests/fixtures, and `evals/cases`/README if coverage changes. First turn uses full system+prefs; follow-ups user text only + `previousInteractionId`; don't accidentally resend full base prompt on continuation unless intentional.
- **Changing S3/storage/upload:** remember MIME/size restrictions (JPEG/PNG/WebP/GIF, 10 MB, one file), key helpers, URL extraction, reference max 14, `FAKE_IMAGE_GENERATION`, startup optional wiring when `AWS_S3_BUCKET` missing. Presigned methods exist on service but routes not verified.
- **Changing auth/identity:** gateway injects `X-User-*`; wallet/worker trust headers; auth-service prefers headers then JWT; shared JWT secret. Changing header names requires coordinated gateway + all consumers/plugins and tests.
- **Frontend polling:** terminal job statuses are `captured`, `failed`, `released`; message terminal statuses `completed`, `failed`. No push/WebSocket.
- **Latest audit baseline:** if you implement fixes for the gaps above, update the relevant audit/AGENTS notes (or note commit drift) so future agents don't rely on stale claims. Do not modify `eng`/audit docs implicitly unless task asks; at minimum keep this file accurate when architecture changes.

---

## 17. Audit artifact status

- `ARCHITECTURE_AUDIT.md` (root): 600-line detailed architecture & communication audit created at baseline commit `3c63b44`; covers overview, service inventory, communication matrix, RabbitMQ, business sequence diagrams, distributed transactions/Saga distinction, patterns, risks/recommendations, classification.
- `ENGINEERING_AUDIT.md` (root): engineering/CV audit covering inspected scope, system overview, top 10 decisions, top 15 features, hidden achievements, technology matrix, gaps, CV-ready bullets/descriptions, claims to avoid.
- `AGENTS.md` (this file): compact but comprehensive handoff context for future agents; point new agents here first, then read the two audits for deeper evidence and line references.
- No application source/config files were modified during the audit work; only these documentation files were added/changed as requested.
