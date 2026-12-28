# ThumbCraft AI — Engineering & CV Achievement Audit

**Audit baseline:** commit `3c63b444b5010aaf36078065a6057aed55509202` (`main`), inspected by reading source, Prisma schemas, package/build config, tests, evaluation scripts, and infrastructure files. **No existing source or configuration file was modified.** This report itself is a new file: `ENGINEERING_AUDIT.md`.

**Evidence rule applied:** claims below are based on tracked implementation, not on README descriptions, package dependencies, comments alone, or planning documents. Where an implementation is partial or an area could not be verified from the repository, it is stated explicitly.

---

## Inspection scope and verification boundaries

### Inspected

- **Monorepo/workspace:** `package.json`, `pnpm-workspace.yaml`, `turbo.json`, `tsconfig.base.json`, workspace package manifests.
- **Shared packages:** `packages/config/src/index.ts`, `packages/errors/src/index.ts`, `packages/logger/src/index.ts`, `packages/messaging-contract/src/index.ts`, `packages/rabbitmq-client/src/index.ts`.
- **Applications:** `apps/api-gateway`, `apps/auth-service`, `apps/wallet-service`, `apps/generation-worker`, `apps/notification-service`, plus the frontend's API client, stores, and polling/session communication flow under `apps/frontend/src`.
- **Persistence:** Prisma schemas and migrations/config for `auth-service`, `wallet-service`, and `generation-worker`; local database initialization script.
- **Async communication:** all RabbitMQ publishers/consumers, queue bindings, BullMQ queue/worker configuration, outbox creation/relay, and wallet billing consumers.
- **AI pipeline:** generation/handling services, validation, prompt registry and preference catalog, Gemini adapter/client, OpenAI prompt enhancer and OpenAI image placeholder, reference-image handling, S3 storage/upload code.
- **Payments:** checkout, Stripe webhook route/service, purchase crediting, wallet transactions, welcome bonus, transaction/package services, and related tests.
- **Testing/evaluation:** Vitest tests and helpers in `generation-worker`, `wallet-service`, and `api-gateway`; eval runner, eval cases, and proof-pack script under `apps/generation-worker/scripts` and `evals/`.
- **Infrastructure:** `docker-compose.yml`, `infra/docker/Dockerfile.template`, `infra/scripts/*`, `infra/k8s/.gitkeep`.

### Not verified / outside this static audit

- No tests, builds, services, migrations, RabbitMQ/Redis/S3/Stripe/Gemini/OpenAI calls, or load tests were executed as part of this review. The report describes code-level behavior, not measured runtime results.
- There are no production deployment manifests, infrastructure-as-code definitions, production secrets, or CI/CD workflows in the inspected repository. `infra/k8s` contains only `.gitkeep`; `docker-compose.yml` provisions infrastructure only; `infra/docker/Dockerfile.template` is a generic template, not a per-service image used by Compose.
- `legacy backend/`, `plan/`, `reference/`, and root planning notes were not treated as evidence of current runtime behavior.
- Production network boundaries, gateway exposure, service discovery, TLS/mTLS, secret management, database replication, broker clustering, and cloud IAM/S3 bucket policy are unknown/unverified.
- Frontend UI components were not exhaustively audited; only the communication/polling/auth-client and store behavior relevant to the architecture were inspected.
- The manual golden-set eval is intentionally outside CI and makes paid external provider calls; no result quality claim is made beyond the harness implementation.

### Classification key

| Classification | Meaning in this report |
|---|---|
| **Fully implemented** | The described mechanism is present and wired into the relevant runtime path (subject to limitations noted). |
| **Partially implemented** | The mechanism works for some paths or has material gaps/edge cases that prevent treating it as end-to-end. |
| **Configured but unused** | Configuration, dependency, route, queue, or schema exists, but no active runtime usage was found. |
| **Planned or not implemented** | No implementation was found; only design intent/comments/plan references, or the capability is absent. |

---

# A. System architecture overview

## A.1 What is actually implemented

ThumbCraft is an **early-stage hybrid distributed microservices monorepo**:

- **Runtime style:** separate Node.js/TypeScript services, each in its own `apps/*` package, communicating over HTTP and RabbitMQ; real image-generation work runs through Redis/BullMQ.
- **Client entry point:** a React/Vite SPA calls a thin Fastify **API Gateway/BFF**, which validates JWTs, performs admin-role checks where required, propagates identity/correlation headers, and proxies requests.
- **Synchronous request path:** Frontend → API Gateway → (`auth-service` | `wallet-service` | `generation-worker`). `generation-worker` also makes synchronous HTTP calls to `wallet-service` for quote, reservation, and synchronous release fallback.
- **Asynchronous integration path:** RabbitMQ topic exchange `platform.events` with durable queues; events trigger wallet effects (welcome bonus, coin capture/release) and email notifications.
- **Asynchronous job path:** BullMQ queue `image-generation` on Redis, consumed by a BullMQ Worker embedded in the `generation-worker` process. RabbitMQ is not the image-generation job queue.
- **Data ownership:** each stateful service has its own Prisma schema and database URL (`auth_db`, `wallet_db`, `generation_db`). Locally, these are distinct databases on one PostgreSQL container. No cross-service database access was found. `notification_db` is created in local init SQL but is not used by `notification-service`.
- **Consistency mechanisms:** idempotent wallet transactions, compare-and-set job finalization, a **partial transactional outbox** in `generation-worker` for normal generation terminal events, and synchronous compensation on enqueue failure. There is no two-phase commit, distributed transaction, formal Saga orchestrator, CQRS, or event sourcing.

```mermaid
flowchart LR
  subgraph Client
    FE["Frontend SPA<br/>React/Vite/Zustand<br/>port 5173 in dev"]
  end

  subgraph Services["Separate Node/Fastify processes"]
    GW["api-gateway :3000<br/>JWT check, header injection,<br/>HTTP/multipart proxy"]
    AUTH["auth-service :3001<br/>users, OTP, JWT issuance"]
    WALLET["wallet-service :3002<br/>wallet ledger, Stripe, AMQP consumer"]
    GEN["generation-worker :3003<br/>HTTP API + BullMQ Worker + outbox relay"]
    NOTIF["notification-service :3004<br/>AMQP consumer + SMTP"]
  end

  subgraph Infra["Local infrastructure (docker-compose)"]
    PG[("PostgreSQL 16<br/>auth_db / wallet_db / generation_db<br/>+ unused notification_db")]
    RMQ{{"RabbitMQ 3.13<br/>topic exchange platform.events"}}
    REDIS[("Redis 7<br/>BullMQ image-generation")]
  end

  subgraph External["External services"]
    STRIPE["Stripe API + webhooks"]
    S3["AWS S3"]
    AI["Gemini Interactions + OpenAI"]
    SMTP["SMTP / MailHog"]
  end

  FE -->|"HTTP + Bearer JWT"| GW
  GW -->|"HTTP proxy"| AUTH
  GW -->|"HTTP proxy"| WALLET
  GW -->|"HTTP + multipart proxy"| GEN

  AUTH -->|"Prisma/SQL"| PG
  WALLET -->|"Prisma/SQL"| PG
  GEN -->|"Prisma/SQL"| PG

  GEN -->|"sync HTTP quote/reserve/release"| WALLET
  STRIPE -->|"direct signed webhook /webhooks/stripe"| WALLET
  WALLET <-->|"HTTPS API"| STRIPE

  GEN -->|"S3 upload/read"| S3
  GEN -->|"provider calls"| AI

  AUTH -->|"publish direct"| RMQ
  WALLET -->|"publish direct"| RMQ
  GEN -->|"outbox relay / direct enhance publish"| RMQ
  RMQ -->|"wallet.events"| WALLET
  RMQ -->|"notification.events"| NOTIF
  NOTIF -->|"SMTP"| SMTP

  GEN -->|"BullMQ enqueue"| REDIS
  REDIS -->|"BullMQ job delivery"| GEN
```

## A.2 Application and service responsibilities

| Deployable | Runtime / persistent ownership | Verified responsibilities | Primary evidence |
|---|---|---|---|
| **frontend** | React + Vite + Tailwind + Zustand SPA; no database | Uses one Axios API client pointed at `VITE_API_BASE_URL` (gateway), attaches Bearer token; auth/verification, generation/chat sessions, wallet/packages/checkout, prompt-enhance, model selection, gallery/admin UI; polls job/message endpoints until terminal and refreshes wallet. | `apps/frontend/src/lib/api-client.ts`; `apps/frontend/src/stores/chat-store.ts`; `apps/frontend/src/stores/wallet-store.ts` |
| **api-gateway** | Fastify `:3000`; no database; no active RabbitMQ usage | Verifies JWTs with shared `JWT_SECRET`; admin role check; injects `X-User-Id/Email/Name/Role` and `X-Correlation-Id`; forwards `Idempotency-Key` and multipart uploads; proxies auth, wallet, models/sessions/messages/gallery/generate/enhance/jobs/uploads; aggregates health for auth, wallet, worker. | `apps/api-gateway/src/app.ts`; `plugins/auth.ts`; `lib/http-client.ts`; `routes/*.ts` |
| **auth-service** | Fastify `:3001`; Prisma + `auth_db`; RabbitMQ publisher | Signup with pending user + hashed OTP; OTP verification marks user verified and returns JWT; login; profile; admin registration with invite secret; publishes `auth.otp_requested` and `user.registered` directly; no AMQP consumer. | `apps/auth-service/src/controllers/*.ts`; `services/otp.service.ts`; `services/password.service.ts`; `services/token.service.ts`; `prisma/schema.prisma` |
| **wallet-service** | Fastify `:3002`; Prisma + `wallet_db`; Stripe SDK; RabbitMQ publisher + consumer | Wallet lookup; coin packages; quote; transactional reserve/capture/release with idempotency keys; welcome bonus; Stripe customer/checkout creation; direct raw-body Stripe webhook verification; idempotent purchase credit; checkout status/transactions; consumes user/generation events and publishes purchase events directly. | `apps/wallet-service/src/services/wallet.service.ts`; `services/checkout.service.ts`; `services/webhook.service.ts`; `routes/webhook.ts`; `handlers/*.ts`; `consumers/wallet-events.consumer.ts` |
| **generation-worker** | Fastify `:3003` + BullMQ Worker + outbox relay in one process; Prisma + `generation_db`; Redis; RabbitMQ; S3; Gemini/OpenAI SDKs | Models/catalog, sessions, messages, jobs, template gallery, uploads; image generation HTTP intake: validate → persist messages/assistant/job → wallet quote/reserve → enqueue; worker executes provider generation, uploads S3, finalizes job/message/session + outbox transactionally; prompt enhancement via OpenAI with wallet billing; outbox relay; health. | `apps/generation-worker/src/index.ts`; `app.ts`; `modules/generate/generate.service.ts`; `modules/generate/finalize.ts`; `modules/enhance/enhance.service.ts`; `lib/outbox.ts`; `queue/*.ts`; `providers/*`; `storage/*` |
| **notification-service** | Fastify `:3004`; RabbitMQ consumer; Nodemailer SMTP; config requires `DATABASE_URL` but no DB client/Prisma usage found | Consumes six routing keys from `notification.events`; sends OTP, welcome, purchase completed/failed, and generation completed/failed emails. `MAIL.verify()` runs at startup before consuming; failure exits process. | `apps/notification-service/src/index.ts`; `consumers/notification-events.consumer.ts`; `handlers/*.ts`; `services/mail.service.ts`; `config.ts`; `package.json` |
| **Shared workspace packages** | Libraries, not independently deployed | Env/config loading (`@platform/config`), typed application errors (`@platform/errors`), Pino logger factory (`@platform/logger`), typed event/queue contract (`@platform/messaging-contract`), amqplib wrapper (`@platform/rabbitmq-client`). | `packages/*/src/index.ts` |

## A.3 Monorepo, workspace, and build orchestration

- **Workspace definition:** `pnpm-workspace.yaml` includes `packages/*` and `apps/*`; root uses `pnpm@9.15.0` and Node `>=20.19.0` (`package.json`).
- **Task orchestration:** root scripts delegate to `turbo run build/dev/test/lint/typecheck`; `turbo.json` defines `build` with `dependsOn: ["^build"]`, outputs in `dist/**` and `src/generated/**`, environment inputs; `dev` depends on `^build`, is persistent, and uncached; `test` has env inputs and coverage outputs.
- **Product-specific scripts:** `pnpm test:prepare` runs `infra/scripts/ensure-test-databases.mjs` to create/migrate `wallet_test` and `generation_test`; `eval:golden` runs the manual eval script through `generation-worker`; `eval:pack` bundles results into a proof pack; `infra:up/down/bootstrap` manage local Compose infra and RabbitMQ topology.
- **Workspace boundaries:** applications depend on shared `@platform/*` workspace packages. No application imports another application's source; integration is over HTTP/RabbitMQ.
- **Legacy/plan artifacts:** `legacy backend/`, `plan/`, `reference/`, and root planning Markdown files are outside active application imports and were excluded from architectural claims.

## A.4 Synchronous vs asynchronous boundaries and data ownership

### Synchronous boundaries

- Client → gateway for all frontend API traffic.
- Gateway → auth-service, wallet-service, generation-worker over HTTP (JSON proxy and multipart proxy).
- `generation-worker` → `wallet-service` over HTTP:
  - `POST /api/wallet/quote` before creating/persisting a billable job;
  - `POST /api/wallet/reserve` during generation and prompt-enhance intake;
  - `POST /api/wallet/release` as synchronous compensation when BullMQ enqueue fails (generation) or when failed-event publish also fails (prompt enhance).
- Stripe → wallet-service directly at `POST /webhooks/stripe`, bypassing the gateway, using a raw-body Buffer parser for signature verification.

### Asynchronous boundaries

- **RabbitMQ integration events:** one durable topic exchange `platform.events`; envelopes typed as `PlatformEvent<T>` in `@platform/messaging-contract`; publishers use direct `channel.publish`; consumers manually `ack` after the handler resolves and call `nack(message, false, false)` on error. No RabbitMQ RPC/request-reply was found.
- **Queues/bindings:**
  - `wallet.events`: `user.registered`, `generation.completed`, `generation.failed` — consumed by `wallet-service`.
  - `notification.events`: `auth.otp_requested`, `user.registered`, `generation.completed`, `generation.failed`, `wallet.purchase_completed`, `wallet.purchase_failed` — consumed by `notification-service`.
  - `generation.worker`: bound to `generation.requested` by `infra/scripts/bootstrap-rabbitmq.mjs` and declared in the contract, but **no publisher or consumer exists** in tracked source. **Configured but unused.**
- **BullMQ:** Redis-backed queue `image-generation`; queued during generation intake with `jobId` equal to the `GenerationJob` UUID; `attempts: 3`, exponential backoff starting at `2000 ms`, worker concurrency `2`. Only normal generation jobs go through this async execution path. Prompt enhance is a synchronous OpenAI call during the HTTP request.

### Data ownership

- `auth-service/prisma/schema.prisma` owns users/OTPs in `auth_db`.
- `wallet-service/prisma/schema.prisma` owns wallets, coin packages, transactions, Stripe customer mappings, checkout sessions in `wallet_db`.
- `generation-worker/prisma/schema.prisma` owns generation models, sessions, messages, jobs, outbox entries, template categories/templates in `generation_db`.
- `notification-service` has no data store despite requiring `DATABASE_URL` in `apps/notification-service/src/config.ts`. **Configured but unused.**
- `infra/scripts/init-databases.sql` creates `auth_db`, `generation_db`, `wallet_db`, unused `notification_db`, and test DBs `generation_test`, `wallet_test` on one local PostgreSQL server. This is **logical database-per-service with shared local infrastructure**, not physically isolated production databases.

## A.5 Implemented architectural patterns vs absent patterns

| Pattern/concept | Status | Verified basis |
|---|---|---|
| Multi-process service boundaries / logical database-per-service | **Fully implemented (logical)** | Separate manifests/processes, each stateful service owns Prisma schema/DB; no cross-service DB access found; shared local Postgres server in Compose. |
| Thin API Gateway / BFF with edge auth | **Fully implemented** | `api-gateway` verifies JWTs, guards admin routes, forwards user/correlation/idempotency context, proxies HTTP/multipart; only light health/proxy logic. |
| Synchronous request-response and service-to-service HTTP | **Fully implemented** | Gateway proxies; worker `WalletClient` quote/reserve/release. |
| Asynchronous integration events (RabbitMQ) | **Partially implemented / selective** | Side effects and settlement are event-driven; auth, generation intake, billing reserve, and job execution are not exclusively event-driven. |
| Background job queue / worker | **Fully implemented** | BullMQ queue + Worker in generation-worker with retries/backoff/concurrency. |
| Transactional outbox | **Partially implemented** | Implemented for normal generation terminal events (`generation_outbox` written with CAS finalization); absent for auth, Stripe purchase, and prompt-enhance events; relay lacks row locking and publisher confirms. |
| Idempotent ledger / optimistic concurrency | **Fully implemented** | Wallet transaction idempotency keys, capture/release conflict checks, job CAS update, unique job idempotency key. |
| Provider adapter / strategy | **Partially implemented** | `createImageProvider` returns working Gemini adapter and an OpenAI image adapter stub (returns 501); OpenAI prompt enhancer is implemented separately. |
| Manual ack / durable queue topology | **Partially implemented** | Durable exchange/queues, persistent messages, manual ack after handler; but failures are dropped with no retry/DLX/DLQ and no publisher confirms. |
| CQRS / separate read models | **Planned or not implemented** | No projections/read stores; services read/write their own tables; frontend polls primary tables. |
| Event sourcing / domain event store | **Planned or not implemented** | No aggregate event stream/event store; outbox stores only terminal generation integration events. |
| Formal orchestration or choreography Saga | **Planned or not implemented** | No saga state machine/process manager; intake orchestration + idempotent handlers + limited sync release compensation only. |
| Distributed transaction / 2PC | **Planned or not implemented** | No cross-service transaction; each service commits locally. |
| Service discovery / gateway resilience controls | **Planned or not implemented** | Static environment-variable URLs; proxy fetch has no timeout/retry/circuit breaker/rate limiting (health check alone uses a 3 s timeout). |

---

# B. Top 10 architectural decisions

## 1. Split the system into domain-owned services with logical database-per-service

- **Decision:** Separate frontend, gateway, auth, wallet, generation, and notification deployables, with service-owned Prisma schemas/databases and no direct cross-service DB access.
- **What was implemented:** Independent `apps/*` packages with own Fastify entrypoints and config; Prisma schemas under `apps/auth-service/prisma`, `apps/wallet-service/prisma`, `apps/generation-worker/prisma`; service-specific `DATABASE_URL`; DB init creates separate logical DBs. Cross-service interaction happens over HTTP/RabbitMQ.
- **Problem solved / rationale:** Keeps domain state and write authority within the owning service, allows independent development and service evolution, and prevents shared-table coupling.
- **Evidence:** `pnpm-workspace.yaml`; `apps/*/package.json`; `apps/auth-service/prisma/schema.prisma`; `apps/wallet-service/prisma/schema.prisma`; `apps/generation-worker/prisma/schema.prisma`; `infra/scripts/init-databases.sql`; no cross-service Prisma imports or queries found.
- **Classification:** **Fully implemented (logical separation).**
- **Limitations:** All local DBs run on one shared PostgreSQL container; `notification_db`/`DATABASE_URL` are unused; no evidence of production network/database isolation, replication, or migrations being automated beyond test DB helper.

## 2. Put a thin API Gateway/BFF at the client edge

- **Decision:** One gateway handles JWT verification, role gating at the edge, identity/context header injection, multipart proxying, and route forwarding to backend services.
- **What was implemented:** `api-gateway` verifies `Bearer` JWTs using shared `JWT_SECRET`, exposes `optionalAuth`/`requireAdmin`, injects `X-User-Id/Email/Name/Role`, generates/forwards `X-Correlation-Id`, forwards `Authorization` and `Idempotency-Key`, proxies multipart uploads, and aggregates basic health checks.
- **Problem solved / rationale:** Gives the SPA a single HTTP surface and keeps authentication/context concerns at the edge rather than duplicating them in UI clients or business services.
- **Evidence:** `apps/api-gateway/src/plugins/auth.ts` (`requireAuth`, `optionalAuth`, `requireAdmin`); `src/lib/http-client.ts` (`buildDownstreamHeaders`, `proxyJson`, `checkServiceHealth`); `src/routes/*.ts`; `src/app.ts`.
- **Classification:** **Fully implemented (basic gateway); resilience/security hardening partial.**
- **Limitations:** Downstream services trust `X-User-*` headers without JWT verification, so direct network access bypasses gateway authentication assumptions. Proxy calls have no timeout/retry/circuit breaker/rate limiting. `/health` always returns top-level `"status":"ok"` even when downstream checks are unavailable and omits `notification-service`. Gateway config/dependencies include RabbitMQ packages and `RABBITMQ_URL`, but no RabbitMQ connection/use exists. `/api/history*` routes proxy to worker endpoints that are not registered there.

## 3. Use a hybrid communication design: HTTP for intake, RabbitMQ for side-effect events, BullMQ for deferred work

- **Decision:** Keep synchronous request/response for client operations and billing reservation, use RabbitMQ integration events for cross-service side effects, and use Redis/BullMQ only for background image generation.
- **What was implemented:** Gateway/service HTTP calls; `generation-worker` synchronous `WalletClient` quote/reserve/release; RabbitMQ publishers/consumers on `platform.events`; BullMQ `image-generation` queue/Worker; correlation IDs in HTTP headers and event envelopes.
- **Problem solved / rationale:** Separates immediate API semantics (auth, authorization, billing hold, job acceptance) from slower or decoupled effects (AI generation, email, wallet settlement), while avoiding making all operations asynchronous.
- **Evidence:** `apps/api-gateway/src/routes/*.ts`; `apps/generation-worker/src/lib/wallet-client.ts`; `packages/messaging-contract/src/index.ts`; `packages/rabbitmq-client/src/index.ts`; `apps/generation-worker/src/queue/generation.queue.ts`; `apps/generation-worker/src/queue/generation.worker.ts`.
- **Classification:** **Fully implemented (hybrid topology); selective event usage.**
- **Limitations:** The event layer is not the system backbone: the primary request path and billing reservation remain synchronous. RabbitMQ uses durable resources and manual ack, but failed handlers are `nack(false,false)`-dropped with no retry/DLX/DLQ, publishing has no confirms, and the `generation.requested` binding/queue is unused. `notification-service` is not in Compose app services or gateway health checks.

## 4. Make wallet billing an idempotent transactional ledger

- **Decision:** Model coins as a wallet balance plus reserved balance backed by a transaction ledger with unique idempotency keys and transactional reserve/capture/release operations.
- **What was implemented:** Prisma `Wallet` (`balanceCoins`, `reservedCoins`) and `Transaction` records; `reserveCoins` moves balance → reserved with key `reserve:{jobId}`; `captureCoins` drops reserved balance with key `capture:{jobId}`; `releaseCoins` moves reserved → balance with key `release:{jobId}`; conflict checks reject capture after release and release after capture; purchase crediting is guarded by unique `stripePaymentId` and key `purchase:{stripePaymentId}`; welcome bonus uses `welcome_bonus:{userId}`.
- **Problem solved / rationale:** Prevents double-spend/double-refund under duplicate HTTP calls, duplicated RabbitMQ events, and retries; makes coin movements auditable and consistent within local DB transactions.
- **Evidence:** `apps/wallet-service/src/services/wallet.service.ts` (`reserveCoins`, `captureCoins`, `releaseCoins`, `creditWelcomeBonus`, `creditPurchase`); `apps/wallet-service/prisma/schema.prisma`; `apps/wallet-service/src/services/wallet.service.test.ts`; `apps/wallet-service/src/handlers/generation-billing.handler.test.ts`.
- **Classification:** **Fully implemented (core ledger safeguards).**
- **Limitations:** `getOrCreateWallet` does find-then-create without conflict handling for concurrent creation. Wallet consumption can remain reserved if finalization/event delivery fails and no compensating action runs; there is no reservation-expiry sweeper. `releaseCoins` returns conflict when capture already exists, and RabbitMQ consumer drops that handler failure. Admission lock contention and failure handling rely on Prisma/PostgreSQL transactions; no production load/soak evidence.

## 5. Execute image generation asynchronously through BullMQ with retries, backoff, concurrency limits, and stable job IDs

- **Decision:** Persist a billable job/messages in PostgreSQL, enqueue a durable background job in Redis/BullMQ, and let a separate Worker path perform provider calls and S3 upload.
- **What was implemented:** `generate()` validates model/aspect/resolution, persists user + processing/queued assistant messages and `GenerationJob`, reserves coins, updates job to `processing`, then enqueues BullMQ job with `jobId = GenerationJob.id`; queue defaults `attempts: 3`, exponential backoff delay `2000 ms`, remove counts; `startGenerationWorker` processes with concurrency `2`; worker rethrows errors so BullMQ retries; terminal finalization updates DB state.
- **Problem solved / rationale:** Keeps slow, failure-prone external AI/S3 work off the intake request after queueing; decouples retry timing from the HTTP caller; tracks status in DB while enabling polling by frontend.
- **Evidence:** `apps/generation-worker/src/modules/generate/generate.service.ts` (`generate`, `processQueuedJob`); `src/queue/generation.queue.ts` (`createGenerationQueue`, `enqueueGenerationJob`); `src/queue/generation.worker.ts` (`startGenerationWorker`); `apps/generation-worker/prisma/schema.prisma` (`GenerationJobStatus`).
- **Classification:** **Fully implemented (queue execution path).**
- **Limitations:** HTTP API, BullMQ Worker, and outbox relay share one process/deployable; scaling API and worker independently is not implemented. Failure finalizer is invoked via `void generateService.finalizeJobFailure(...)` from the `failed` event listener without awaiting it. No stale nonterminal-job sweeper was found. BullMQ Redis is a single local Redis in Compose.

## 6. Finalize generation state with compare-and-set and a transactional outbox for terminal events

- **Decision:** Make terminal job state, assistant/session updates, and the corresponding integration event row commit atomically in one PostgreSQL transaction, then publish through a retrying relay.
- **What was implemented:** `finalizeCompleted` runs one Prisma `$transaction` that updates the job only if status is in `NON_TERMINAL` (`created|reserved|processing`) to `captured`, completes the assistant message, advances session `latestMessageId`/`latestAssistantMessageId`/`latestInteractionId`, and inserts a unique `GenerationOutbox` row. `finalizeFailed` similarly claims nonterminal jobs as `failed`, marks a non-completed assistant failed, and inserts a `generation.failed` outbox row. `startOutboxRelay` ticks immediately and every `OUTBOX_RELAY_INTERVAL_MS` (default 5000 ms), publishing pending rows and recording `publishedAt` or incrementing `attempts`/`lastError`. `ensureTerminalEvent` can backfill a missing completed event for an already captured legacy/stale job whose assistant row has an image.
- **Problem solved / rationale:** Prevents two concurrent finalizers from both winning, prevents a completed job from being overwritten as failed, and closes the crash window between DB state change and event publication for the main generation settlement path.
- **Evidence:** `apps/generation-worker/src/modules/generate/finalize.ts` (`finalizeCompleted`, `finalizeFailed`, `ensureTerminalEvent`); `src/lib/outbox.ts` (`relayOutbox`, `startOutboxRelay`); `apps/generation-worker/prisma/schema.prisma` (`GenerationOutbox`, unique `jobId`, pending index); `src/modules/generate/generate.service.test.ts` (double-finalize, relay retry, publish-failure cases).
- **Classification:** **Partially implemented overall (outbox is correct for the normal generation terminal path only).**
- **Limitations:** Auth events, Stripe purchase events, and prompt-enhance terminal events publish directly outside outbox transactions. Relay has no row-claim/lock (`findMany` then update) and the immediate `tryRelayOutbox` calls can overlap with scheduled relay or other instances, so duplicate publishes are possible. Channel is not a confirm channel, so `publishedAt` can be stamped after an unconfirmed `publish`. No max-attempt dead-letter/replay/pruning exists; after 20 attempts it only logs warnings. `ensureTerminalEvent` only reconstructs jobs with a completed assistant image; it is not a general sweeper.

## 7. Isolate the AI provider behind an adapter with stateful Gemini Interactions continuity and prompt assembly

- **Decision:** Keep model/provider selection in the worker, translate requests through an `ImageProvider` interface, and preserve multi-turn image context using Gemini interaction IDs rather than resending the entire conversation/prompt every turn.
- **What was implemented:** `createImageProvider` chooses adapter by DB `Provider` enum; `GeminiImageAdapter` calls `client.interactions.create` with snake_case `response_format` (`aspect_ratio`, `image_size`), optional `previous_interaction_id`, text or multimodal input parts, base64/URL image extraction, and deduplication of returned images. `generate()` derives `isFirstTurn = !session.latestInteractionId`; first turn builds base system prompt + preferences + user text via `resolveProviderInput`; follow-up turns send user text only; `finalizeCompleted` stores the returned `interactionId` on the assistant message and session head. The preference catalog is versioned (`PREFERENCE_CATALOG_VERSION = 1`) and snapshotted on user messages; validation uses catalog options.
- **Problem solved / rationale:** Encapsulates provider-specific wire formats and makes iterative thumbnail edits stateful without repeating full system instructions/preferences on every turn, reducing prompt payload and preserving visual continuity.
- **Evidence:** `apps/generation-worker/src/providers/types.ts`; `providers/index.ts`; `providers/gemini/gemini.image-adapter.ts` (`GeminiImageAdapter.generate`, `buildInteractionInput`, `extractImages`); `src/prompts/build-generation-prompt.ts` (`resolveProviderInput`, `resolveUserText`, `buildFinalGenerationPrompt`, `buildPreferencesBlock`); `src/prompts/preference-catalog.ts`; `prisma/schema.prisma` (`GenerationSession.latestInteractionId`, `GenerationMessage.interactionId`).
- **Classification:** **Partially implemented as a multi-provider abstraction; Gemini path is implemented, OpenAI image path is a placeholder.**
- **Limitations:** `OpenAIImageAdapter` throws 501 for generation; only Gemini is a usable image-generation provider in inspected source. The follow-up path relies on a stored `latestInteractionId`; failure/retry semantics around provider continuity depend on the last finalized session head. There are no provider failover/routing policies, circuit breakers, or measured latency/cost claims in code. Prompt enhancement is a separate synchronous OpenAI chat-completions path.

## 8. Handle Stripe payments through hosted Checkout plus a raw-body, signature-verified webhook

- **Decision:** Use Stripe Checkout sessions and accept Stripe webhooks directly in `wallet-service` with raw-body signature verification rather than proxying webhooks through the authenticated client gateway.
- **What was implemented:** Checkout service creates/reuses Stripe customer mapping and creates Checkout Session with metadata; route `/webhooks/stripe` is registered in an isolated Fastify scope with a Buffer JSON parser; `handleStripeWebhook` verifies `Stripe-Signature` via `stripe.webhooks.constructEvent`; handles completed, expired, and async-payment-failed events; completed path calls idempotent `creditPurchase`, marks checkout completed, and publishes `wallet.purchase_completed` only when newly credited; failure path updates pending checkout to failed/expired and publishes `wallet.purchase_failed`.
- **Problem solved / rationale:** Offloads card handling to Stripe, authenticates webhook payloads against tampering, and makes coin crediting safe against repeated Stripe deliveries via unique payment/idempotency keys.
- **Evidence:** `apps/wallet-service/src/services/checkout.service.ts`; `src/routes/webhook.ts` (`registerStripeWebhookRoutes`); `src/services/webhook.service.ts` (`handleStripeWebhook`, `handleCheckoutCompleted`, `handleCheckoutFailed`); `src/services/wallet.service.ts` (`creditPurchase`); `apps/wallet-service/prisma/schema.prisma`.
- **Classification:** **Fully implemented (webhook verification + idempotent crediting); notification publication is non-atomic.**
- **Limitations:** Purchase DB credit, checkout status update, and RabbitMQ notification publish are separate operations with no outbox. If publish fails after credit (or status update fails after credit), Stripe retry finds the existing transaction (`credited: false`) and returns before publishing, permanently losing receipt notification absent manual recovery. Failure-event publish similarly only occurs when a pending status row was updated. No tests were found for the Stripe webhook path itself in inspected test files.

## 9. Store generated and uploaded images in S3 through a storage abstraction

- **Decision:** Put object-key construction, URL resolution, uploads, base64 conversion, and existence/delete helpers behind `S3StorageService`, with uploaded/generated images addressed by deterministic user/session/object paths.
- **What was implemented:** `uploadBuffer`/`uploadBase64` write Buffer/base64 inputs to S3 and return public/CDN URL; `getObjectBuffer`/`getObjectBase64` download objects for provider reference images; `extractKeyFromUrl` maps public/CDN/virtual-hosted/path-style URLs back to object keys; `UploadService` validates image MIME types (JPEG/PNG/WebP/GIF), non-empty content, and 10 MB max before upload; multipart registration in worker limits file size 10 MB and one file; generated images are uploaded under `generated/` using assistant message ID. Presigned upload/download helper methods exist on `S3StorageService`.
- **Problem solved / rationale:** Centralizes object path/URL logic and keeps provider/storage details out of route handlers; normalizes the multiple URL forms used by S3/CDN and lets references/templates be read back as base64 for multimodal generation.
- **Evidence:** `apps/generation-worker/src/storage/s3.service.ts` (`S3StorageService`, `extractKeyFromUrl`, `uploadBuffer`, `uploadBase64`, `getObjectBase64`, `createPresignedUploadUrl`, `createPresignedDownloadUrl`); `src/storage/keys.ts`; `src/modules/uploads/upload.service.ts`; `src/modules/generate/generate.service.ts` (`resolveReferenceImages`, generated upload); `src/app.ts` multipart config.
- **Classification:** **Fully implemented (core S3 upload/read and file validation); optional presigned upload/download methods exist, but end-to-end route usage was not found/verified.**
- **Limitations:** Local Compose has no MinIO/S3 emulator; S3 bucket/CDN/IAM policy are external/unverified. If `AWS_S3_BUCKET` is unset, upload service is not registered and real generation fails with 503 when storage is absent. No image-content malware scanning or object lifecycle policy was found.

## 10. Use shared workspace packages and typed integration contracts across services

- **Decision:** Extract common runtime concerns and event contracts into workspace libraries so apps share validation, errors, logging, broker wrapping, and event naming/types instead of duplicating them.
- **What was implemented:** `@platform/config` (`loadConfig`, `baseServiceSchema`, Zod) validates env at startup; `@platform/errors` defines `AppError` and common error codes/status mapping; `@platform/logger` wraps Pino; `@platform/messaging-contract` defines exchange, routing keys, queues, `PlatformEvent<T>`, and payload interfaces; `@platform/rabbitmq-client` wraps connect/publish/consume/close. Turbo builds packages before dependent apps (`^build`).
- **Problem solved / rationale:** Reduces drift across independently deployed services, ensures invalid env is rejected at boot, and gives TypeScript consumers a shared contract for event payloads/routing keys.
- **Evidence:** `packages/config/src/index.ts`; `packages/errors/src/index.ts`; `packages/logger/src/index.ts`; `packages/messaging-contract/src/index.ts`; `packages/rabbitmq-client/src/index.ts`; `turbo.json`; app `config.ts` modules.
- **Classification:** **Fully implemented (shared libraries/contracts); runtime message validation/deduplication is not implemented.**
- **Limitations:** Messaging contracts are compile-time TypeScript interfaces/enums only; incoming JSON is cast to `PlatformEvent<TPayload>` without runtime schema validation or event versioning. No consumer inbox/dedup check on `eventId`/`messageId`. `notification-service` has no tests and carries unused `DATABASE_URL`; `api-gateway` carries unused RabbitMQ config/dependencies.

---

# C. Top 15 engineering features

1. **Idempotent coin wallet ledger with transactional reserve/capture/release**
   - **What is implemented:** Prisma transactions move coins between `balanceCoins` and `reservedCoins`, write audit `Transaction` rows, and enforce unique idempotency keys per operation; pre-checks plus unique-constraint catch/re-read handle duplicate calls; capture/release check the opposing terminal key and throw `CONFLICT` if the job was already settled the other way.
   - **Evidence:** `apps/wallet-service/src/services/wallet.service.ts` (`reserveCoins`, `captureCoins`, `releaseCoins`, `creditPurchase`, `creditWelcomeBonus`); `apps/wallet-service/prisma/schema.prisma` (`Transaction` unique `idempotencyKey`/`stripePaymentId`); tests in `wallet.service.test.ts` and `generation-billing.handler.test.ts`.
   - **Architectural benefit:** Makes duplicate events/requests safe at the wallet boundary and gives auditable coin movement history.
   - **Classification:** **Fully implemented.**
   - **Limitations:** No automatic recovery for reservations orphaned by a crash between reserve and job/enqueue processing; `getOrCreateWallet` create-race unhandled; wallet handler errors are dropped by the RabbitMQ consumer wrapper.

2. **Compare-and-set terminal finalization with transactional outbox for generation events**
   - **What is implemented:** `finalizeCompleted`/`finalizeFailed` atomically claim a nonterminal job, update message/session state, and insert the matching outbox event; outbox rows have unique `jobId`, stable event ID, and retry metadata. Immediate relay plus interval relay (default 5 s) retries pending rows.
   - **Evidence:** `apps/generation-worker/src/modules/generate/finalize.ts`; `src/lib/outbox.ts`; `apps/generation-worker/prisma/schema.prisma`; `generate.service.test.ts` tests "double finalize publishes once", "relay retries after a publish failure".
   - **Architectural benefit:** Eliminates dual-winner finalization and the local DB-to-event publish window for the normal generation settlement path.
   - **Classification:** **Partially implemented (only normal generation terminal events).**
   - **Limitations:** Relay has no row locking/claims, no publisher confirms, no max-attempt DLQ/replay, and no pruning. Immediate and timer relays can overlap across instances/paths. Prompt enhance/auth/purchase events are outside the outbox.

3. **BullMQ background generation pipeline with retries, exponential backoff, concurrency limit, and stable job ID**
   - **What is implemented:** Queue `image-generation` configured with `attempts: 3`, exponential backoff `delay: 2000`, remove counts, and `jobId = payload.jobId`; Worker concurrency `2`; `processQueuedJob` throws on failure to trigger retries; terminal jobs are skipped on redelivery.
   - **Evidence:** `apps/generation-worker/src/queue/generation.queue.ts`; `src/queue/generation.worker.ts`; `src/modules/generate/generate.service.ts`; worker startup in `src/index.ts`.
   - **Architectural benefit:** Reliable retry-friendly asynchronous execution with duplicate enqueue protection tied to the DB job identity.
   - **Classification:** **Fully implemented (core queue mechanics).**
   - **Limitations:** Exhausted retries invoke `finalizeJobFailure` via fire-and-forget `void` in the `failed` event listener; process crash can strand job/reservation. No independent worker scaling or stale-job sweeper. No runtime BullMQ/Redis integration test was found.

4. **Client Idempotency-Key and unique generation job constraint**
   - **What is implemented:** Gateway forwards `Idempotency-Key`; generate controller passes it to `GenerateService.generate`; `GenerationJob.idempotencyKey` is unique; duplicate same-key request throws `CONFLICT` instead of creating a second job or second wallet reserve (verified by test).
   - **Evidence:** `apps/api-gateway/src/routes/generations.ts`; `packages/...`; `apps/generation-worker/src/modules/generate/generate.service.ts`; `prisma/schema.prisma` (`idempotencyKey String @unique`); `generate.service.test.ts` idempotency test; gateway proxy test asserts header forwarding.
   - **Architectural benefit:** Prevents duplicate client retries from creating duplicate billable work; links API idempotency to job identity.
   - **Classification:** **Fully implemented (generation path); enhance path reuses job idempotency key but prompt-enhance service wasn't tested in the inspected suite.**
   - **Limitations:** Duplicate request returns 409 rather than replaying the original response; only generation path has explicit retry/idempotency test coverage. No TTL/cleanup strategy found for idempotency keys.

5. **Provider abstraction and stateful Gemini Interactions continuation**
   - **What is implemented:** `ImageProvider` interface; `createImageProvider` factory; `GeminiImageAdapter` uses Gemini Interactions with `previous_interaction_id` for follow-up turns; extracts base64 images from multiple response shapes and dedupes; assistant `interactionId` is stored and promoted to session `latestInteractionId` on finalization; first-turn vs follow-up determination is persisted in user-message metadata.
   - **Evidence:** `apps/generation-worker/src/providers/types.ts`; `providers/index.ts`; `providers/gemini/gemini.image-adapter.ts`; `src/modules/generate/generate.service.ts`; `src/modules/generate/finalize.ts`; `prisma/schema.prisma`; evals case `10-follow-up-iterate.json` referenced by `evals/README.md`.
   - **Architectural benefit:** Preserves visual conversation context without resending full conversation history; isolates provider wire format behind a stable interface.
   - **Classification:** **Fully implemented for Gemini; Partially implemented overall provider abstraction because OpenAI image generation throws 501.**
   - **Limitations:** Only Gemini image generation is usable; no fallback provider. No provider latency/cost instrumentation beyond eval script latency output. Continuation assumes successful finalization of prior turn.

6. **First-turn prompt assembly, follow-up minimal input, and versioned preference catalog**
   - **What is implemented:** `resolveUserText` chooses enhanced prompt if `usedEnhancedPrompt` and present; `resolveProviderInput` produces full base system + main objective + supporting preferences block on first turn and only trimmed user text on later turns; preference block encodes accent-not-wash color rule, text on/off rules, face emphasis; `parseGenerateBody` validates model UUID, prompt <= 4000 chars, preference select options from `PREFERENCE_CATALOG`, and strips text style/content when text is disabled; `_catalogVersion` is stored in preference JSON.
   - **Evidence:** `apps/generation-worker/src/prompts/build-generation-prompt.ts`; `src/prompts/preference-catalog.ts` (`PREFERENCE_CATALOG_VERSION`, `getPreferenceOptions`); `src/modules/generate/generate.validation.ts` (`parseGenerateBody`); `src/modules/generate/generate.service.ts` (preferences persistence, provider input).
   - **Architectural benefit:** Moves prompt design into a testable/versioned code path, enforces valid preference values server-side, and reduces repeated prompt tokens on follow-ups.
   - **Classification:** **Fully implemented.**
   - **Limitations:** Prompt quality/efficacy is not proven by static code; eval harness is manual and includes manual human-glance checks. Validation rejects unknown prompt length only at 4000; no per-user content moderation/moderation service found.

7. **Multimodal reference-image pipeline with S3 key/URL normalization and bounded references**
   - **What is implemented:** User messages store `referenceImageUrls`/`referenceTemplateIds`; worker resolves up to `MAX_REFERENCE_IMAGES = 14` URLs by downloading from S3 and converting to base64; Gemini adapter builds multimodal input parts (`image` with `data`+`mime_type` or `uri`); generated images are uploaded to S3 under generated/session/assistant-scoped keys and public/CDN URL returned.
   - **Evidence:** `apps/generation-worker/src/modules/generate/generate.service.ts` (`resolveReferenceImages`, `MAX_REFERENCE_IMAGES`, upload); `src/storage/s3.service.ts`; `src/providers/gemini/gemini.image-adapter.ts` (`buildInteractionInput`); `prisma/schema.prisma` (`GenerationMessage.referenceImageUrls`); `apps/frontend` composer/API types.
   - **Architectural benefit:** Supports image-to-image/edit workflows with normalized S3 references and avoids leaking storage-provider details into provider adapters.
   - **Classification:** **Fully implemented (core path).**
   - **Limitations:** If S3 storage is not configured, reference reads/generation fail with 503. Reference images are loaded into memory as base64; no stated performance/size benchmark beyond 10 MB upload validation. No virus scanning or content moderation found.

8. **Stripe Checkout lifecycle and signed raw-body webhook processing**
   - **What is implemented:** Wallet creates/reuses Stripe customer, creates Checkout Session with package/user metadata, stores pending `CheckoutSession`; `/webhooks/stripe` uses isolated Buffer body parser; `handleStripeWebhook` validates signature, handles completed/expired/async-failed events, invokes idempotent `creditPurchase`, marks checkout completed/reason, and publishes purchase events.
   - **Evidence:** `apps/wallet-service/src/services/checkout.service.ts`; `src/routes/webhook.ts`; `src/services/webhook.service.ts`; `src/services/wallet.service.ts`; `prisma/schema.prisma`.
   - **Architectural benefit:** Keeps card data out of application servers, enforces webhook authenticity, and makes credit idempotent under Stripe retries.
   - **Classification:** **Fully implemented (verification/crediting core); Partially implemented for reliable post-credit notification publication.**
   - **Limitations:** Non-atomic credit → status → publish; retry after credit doesn't republish event. No dedicated webhook test found. No refund/chargeback/dispute handling in scope of inspected webhook switch. `handleCheckoutCompleted` reads required identity from Stripe metadata and returns quietly (logging error) if missing; no retry/ack distinction.

9. **Failure compensation and delivered-image reconciliation for generation**
   - **What is implemented:** If BullMQ enqueue throws, worker fails assistant/job and calls synchronous wallet release, then marks job `released` on success. On exhausted retries, `finalizeJobFailure` checks job state; if assistant already completed with an image, it executes `finalizeCompleted` (capture path) instead of refunding; otherwise `finalizeFailed` inserts failed event for wallet release. Already terminal jobs are skipped on redelivery; legacy captured jobs with missing outbox can be backfilled by `ensureTerminalEvent`.
   - **Evidence:** `apps/generation-worker/src/modules/generate/generate.service.ts` (`generate` catch, `processQueuedJob`, `finalizeJobFailure`); `finalize.ts`; tests "retry after a publish failure finalizes instead of stranding", "publish failure on the last attempt does not refund a delivered image", "failed job is skipped on re-delivery".
   - **Architectural benefit:** Prevents double settlement/free delivered images in key race scenarios and provides limited local reconciliation.
   - **Classification:** **Partially implemented.**
   - **Limitations:** `void finalizeJobFailure` not awaited can lose failure finalization on crash; no periodic sweep for stale nonterminal jobs or orphaned reservations; reserve- then-status-update failure can leave coins reserved; failed generation via event leaves job status `failed` rather than `released` (release only changes wallet). Review of all crash points shows no full distributed recovery guarantee.

10. **Prompt-enhancement endpoint with OpenAI integration, wallet billing, and fallback release**
    - **What is implemented:** `EnhanceService.enhancePrompt` quotes wallet (`prompt_enhance`), creates `GenerationJob(kind=prompt_enhance)`, reserves coins, calls OpenAI chat completion through `PromptEnhancer`, publishes completed event, marks job captured, returns enhanced prompt/model/version; on failure marks job failed and publishes failed event; if failed publish also fails, attempts synchronous wallet release and marks released.
    - **Evidence:** `apps/generation-worker/src/modules/enhance/enhance.service.ts`; `src/providers/openai/prompt-enhancer.ts`; `src/providers/openai/openai.client.ts`; `src/modules/enhance/*`; `src/config.ts` (`OPENAI_ENHANCE_MODEL`, default `gpt-5-mini`); `src/index.ts` optional wiring when `OPENAI_API_KEY` set.
    - **Architectural benefit:** Reuses the coin ledger and job audit model for a second paid AI capability.
    - **Classification:** **Partially implemented (functional path, non-transactional consistency).**
    - **Limitations:** Publishes `generation.completed` before updating job to `captured`; if that DB update fails, catch marks job failed and attempts to publish `generation.failed`—wallet first-wins conflict prevents double settlement but DB/event state can diverge. Direct publishes bypass outbox. Notification handler ignores prompt_enhance events by design. No dedicated enhance tests found in inspected test inventory; OpenAI call is synchronous within HTTP request.

11. **Central validation, typed domain errors, and environment schema validation**
    - **What is implemented:** Zod env schemas loaded per service via `@platform/config` (`loadConfig`) fail fast with formatted field errors; `AppError` centralizes codes/status codes; worker validates model visibility and supported aspect ratio/resolution against DB model catalog, validates UUID format, prompt non-empty/<=4000, preference values from catalog, arrays, boolean/string prompt flags, and text-field stripping; auth services validate signup/verify input.
    - **Evidence:** `packages/config/src/index.ts`; `packages/errors/src/index.ts`; `apps/generation-worker/src/modules/generate/generate.validation.ts`; `generate.service.ts` model capability checks; `apps/auth-service/src/controllers/*.ts` validators; Fastify error-handler plugins in services.
    - **Architectural benefit:** Rejects invalid input early, keeps errors consistent across services, and prevents unsupported model/ratio/resolution combinations from entering queue/provider flow.
    - **Classification:** **Fully implemented.**
    - **Limitations:** No request-level schema validation framework was observed across all services beyond manual/Zod checks; inbound RabbitMQ event payloads are not runtime-validated. No gateway rate limiting or abuse throttling found.

12. **Hashed OTP/password auth flow with JWT issuance and admin role gating**
    - **What is implemented:** Passwords and 6-digit OTPs are hashed with bcryptjs (10 rounds); OTP records have `expiresAt` and single-use `consumedAt`; signup creates pending user + OTP and publishes `auth.otp_requested`; verify checks email state/OTP, marks verified, returns signed JWT, publishes `user.registered`; admin registration checks invite secret and creates verified admin; gateway validates JWT and role for protected/admin routes.
    - **Evidence:** `apps/auth-service/src/services/password.service.ts`; `services/otp.service.ts`; `controllers/signup.controller.ts`; `controllers/verify-otp.controller.ts`; `controllers/admin-register.controller.ts`; `services/token.service.ts`; `apps/api-gateway/src/plugins/auth.ts`; `apps/auth-service/prisma/schema.prisma`.
    - **Architectural benefit:** Provides basic credential protection, time-limited single-use verification codes, and consistent edge JWT authorization.
    - **Classification:** **Fully implemented (core flows); security hardening gaps remain.**
    - **Limitations:** Shared `JWT_SECRET` across gateway/auth-service; plain equality for admin invite secret; downstream services trust `X-User-*` headers; OTP is sent in RabbitMQ event payload; no rate limiting/brute-force lockout found; no auth-service tests found. No refresh-token/revocation mechanism found.

13. **Correlation IDs, structured logging, and typed event envelope**
    - **What is implemented:** Gateway `buildDownstreamHeaders` adds `X-Correlation-Id` derived from request; worker app hook reads incoming `x-correlation-id` or generates UUID; worker propagates correlation ID to wallet HTTP client and logs; logger package creates Pino-based service logger with level/service; `PlatformEvent` envelope includes `eventId`, `correlationId`, `timestamp`, `userId`, optional `jobId`, payload; RabbitMQ publish sets `messageId=event.eventId` and `correlationId`.
    - **Evidence:** `apps/api-gateway/src/lib/http-client.ts`; `apps/generation-worker/src/app.ts`; `apps/generation-worker/src/lib/wallet-client.ts`; `packages/logger/src/index.ts`; `packages/messaging-contract/src/index.ts`; `packages/rabbitmq-client/src/index.ts`.
    - **Architectural benefit:** Improves request/event traceability across HTTP and RabbitMQ hops and standardizes logs for debugging.
    - **Classification:** **Fully implemented (basic correlation/logging); observability beyond logs partial.**
    - **Limitations:** No OpenTelemetry/metrics/tracing backend found; consumers do not validate envelope/payload at runtime or dedupe on `eventId`; notifications have no persisted delivery log.

14. **Real-PostgreSQL Vitest suites with resettable test databases and injected fakes**
    - **What is implemented:** `ensure-test-databases.mjs` creates/migrates `wallet_test` and `generation_test`; test setup connects Prisma to test DB and truncates tables between tests; wallet tests exercise reserve/capture/release conflicts/idempotency against real Postgres; generation tests inject fake queue/RabbitMQ/wallet and use real Prisma; gateway proxy test stubs fetch and asserts JWT rejection and header forwarding.
    - **Evidence:** `infra/scripts/ensure-test-databases.mjs`; `apps/wallet-service/src/test/setup.ts`; `wallet.service.test.ts`; `generation-billing.handler.test.ts`; `apps/generation-worker/src/test/setup.ts`, `fakes.ts`, `fixtures.ts`; `generate.service.test.ts`; `app.generate.inject.test.ts`; `apps/api-gateway/src/test/helpers.ts`; `routes/generations.proxy.test.ts`.
    - **Architectural benefit:** Tests real Prisma/Postgres semantics (constraints, transactions, idempotency conflict branches) while isolating network/external dependencies with fakes.
    - **Classification:** **Fully implemented for the tested slices.**
    - **Limitations:** No tests found for auth-service, notification-service, Stripe webhook, upload/S3, real RabbitMQ integration, real BullMQ/Redis worker, full HTTP→queue→provider e2e, or frontend; no CI workflow found; test DB preparation requires a running local Postgres.

15. **Manual golden-set evaluation harness and proof-pack builder for AI output checks**
    - **What is implemented:** `pnpm eval:golden` loads 14 JSON cases from `evals/cases`, assembles prompts using the same `resolveUserText` + `resolveProviderInput` path as production, invokes real Gemini via `GeminiImageAdapter`, supports `continueFrom` continuation and local reference fixtures, scores automated checks (`has_image_bytes`, `min_bytes`, `aspect_ratio` with tolerance) and records `human_glance` checks as manual, saves per-case images/JSON + `summary.json`, and exits non-zero on automated failures. `pnpm eval:pack` packages inputs/outputs into a shareable directory/zip.
    - **Evidence:** `apps/generation-worker/scripts/eval-golden.ts` (`readImageSize`, `scoreChecks`, main loop); `evals/README.md`; `evals/cases/*.json`; `infra/scripts/pack-eval-proof.mjs`; root `package.json` scripts `eval:golden`, `eval:pack`.
    - **Architectural benefit:** Establishes an explicit quality/feedback loop for prompt and provider changes using production prompt assembly code, with reproducible inputs/outputs and documented manual-review boundary.
    - **Classification:** **Fully implemented (manual tool, explicitly not CI).**
    - **Limitations:** Costs money, requires real `GEMINI_API_KEY`, is manual and not part of CI; automated checks are basic structural checks (non-empty/min bytes/aspect ratio), and semantic quality checks depend on manual human glance. No stored reference-image diffing per README.

---

# D. Hidden engineering achievements

These are easy-to-overlook implementation details that show non-trivial engineering judgment, together with the exact evidence and limits.

1. **Delivered-image capture-wins reconciliation.**
   - **Finding:** If a BullMQ generation job fails after the assistant row has already been completed with an image, failure handling routes through `finalizeCompleted` (capturing coins) instead of releasing/refunding. This protects against a free-image/refund race when publish/finalization errors occur on late attempts; specifically tested by "publish failure on the last attempt does not refund a delivered image" and "retry after a publish failure finalizes instead of stranding".
   - **Evidence:** `apps/generation-worker/src/modules/generate/generate.service.ts` (`processQueuedJob` assistant completed branch, `finalizeJobFailure`); `generate.service.test.ts`.
   - **Classification:** **Fully implemented.**
   - **Limitation:** Depends on finalizer actually being invoked; `void finalizeJobFailure` is fire-and-forget and no sweeper repairs crashes.

2. **Legacy/stale outbox backfill (`ensureTerminalEvent`).**
   - **Finding:** For an already-captured job missing its outbox row, the worker reconstructs a `generation.completed` outbox row from the completed assistant message/image and handles concurrent unique-constraint races (`P2002`). This shows migration-compatible reconciliation rather than assuming every terminal job already has an outbox row.
   - **Evidence:** `apps/generation-worker/src/modules/generate/finalize.ts` (`ensureTerminalEvent`, `isUniqueConstraintError`); called from `processQueuedJob` when skipping a captured job.
   - **Classification:** **Fully implemented (limited backfill).**
   - **Limitation:** Only works when a completed assistant message with `imageUrl` exists; cannot reconstruct enhance jobs or failed events; not a full sweeper.

3. **Outbox relay is both event-driven-immediate and timer-backed, with pending-row retry fields.**
   - **Finding:** The worker attempts immediate relay after finalization/enqueue and also runs `startOutboxRelay` immediately and every `OUTBOX_RELAY_INTERVAL_MS` (default 5000 ms, timer `unref()`'d) so a publish failure does not fail the generation job once the DB transaction is durable. Rows keep `attempts` and `lastError` for diagnostics.
   - **Evidence:** `apps/generation-worker/src/lib/outbox.ts`; `apps/generation-worker/src/config.ts`; `generate.service.ts` `tryRelayOutbox`.
   - **Classification:** **Partially implemented (delivery retry exists; concurrency/confirmation gaps).**
   - **Limitation:** No row locking, publisher confirms, DLQ, or pruning; duplicate publishes possible and multi-instance behavior is not coordinated.

4. **Unique database-backed event/job identity across queue and ledger.**
   - **Finding:** The `GenerationJob` UUID is reused as the BullMQ `jobId`, as the wallet `jobId`, in event envelopes, and in outbox uniqueness. This gives one consistent identity across local job state, queue dedupe, and wallet idempotency keys. Outbox event ID is also a stable UUID reused as RabbitMQ `messageId`.
   - **Evidence:** `apps/generation-worker/src/modules/generate/generate.service.ts`; `src/queue/generation.queue.ts`; `src/lib/events.ts`; `src/modules/generate/finalize.ts`; `apps/generation-worker/prisma/schema.prisma`; wallet keys in `wallet.service.ts`.
   - **Classification:** **Fully implemented.**
   - **Limitation:** Wallet consumers still need to dedupe (implemented via idempotency keys); consumers like notification have no dedupe, so repeated event delivery can send duplicate email.

5. **S3 URL/key normalization handles CDN, virtual-hosted, and path-style URLs.**
   - **Finding:** `S3StorageService.extractKeyFromUrl` decodes URL paths and maps public CDN base, S3 virtual-hosted domains, and path-style URLs back to object keys; `getObjectBase64` then relies on that key resolution. This avoids hardcoding a single bucket URL format when loading reference images for multimodal provider calls.
   - **Evidence:** `apps/generation-worker/src/storage/s3.service.ts` (`extractKeyFromUrl`, `resolveKey`, `getObjectBase64`); `storage/keys.ts`.
   - **Classification:** **Fully implemented.**
   - **Limitation:** URL matching is constrained to configured bucket/public base formats; arbitrary external URLs are rejected rather than proxied.

6. **Separate Redis connection for BullMQ Worker and graceful shutdown ordering.**
   - **Finding:** `generation-worker` creates one Redis connection for the Queue and a separate connection for the Worker (comment references BullMQ recommendation), and handles SIGINT/SIGTERM by stopping the outbox relay, closing the Worker, Queue, Queue Redis, Fastify app, RabbitMQ, and Prisma in sequence. This is conscious resource lifecycle management rather than process default exit.
   - **Evidence:** `apps/generation-worker/src/index.ts` (`start`, `shutdown`); `src/queue/redis.ts`.
   - **Classification:** **Fully implemented for generation-worker; not verified for every service.**
   - **Limitation:** Gateway shutdown/health behavior and no centralized operational lifecycle supervision were not verified; this is local process lifecycle, not graceful drain across multiple replicas.

7. **Stripe webhook route is deliberately isolated with its own raw-body parser scope.**
   - **Finding:** Fastify app registers the webhook route inside a nested scope with an `application/json` Buffer content parser, avoiding conflicts with the global JSON parser and preserving the exact raw bytes required for Stripe signature verification. Gateway does not proxy the webhook route.
   - **Evidence:** `apps/wallet-service/src/routes/webhook.ts` (`registerStripeWebhookRoutes`); `apps/wallet-service/src/services/webhook.service.ts`.
   - **Classification:** **Fully implemented.**
   - **Limitation:** Signature verification is solid, but post-credit event publishing is still non-transactional and retry-sensitive (see gaps).

8. **First-turn vs follow-up persistence and provider-input snapshot.**
   - **Finding:** The worker persists exact assembled `providerInput`, preference JSON with catalog version, `requiredAspectRatio`/`requiredResolution`, and `isFirstTurn` metadata on the user message, then uses these stored values in the asynchronous worker. This keeps asynchronous execution faithful to the request-time model/session state even if later turns occur or the session head changes.
   - **Evidence:** `apps/generation-worker/src/modules/generate/generate.service.ts` (message creation with `providerInput`, preferences, metadata); `prisma/schema.prisma` (`GenerationMessage` fields); `build-generation-prompt.ts`; `evals/README.md` (same prompt-assembly path used by eval).
   - **Classification:** **Fully implemented.**
   - **Limitation:** Storage duplicates provider input/prompt data, increasing DB row size; `providerInput` can include full base prompt/preferences on first turn. No retention/redaction policy found.

9. **Test doubles are injected at service boundaries while persistence remains real.**
   - **Finding:** Generation tests use real Prisma/Postgres and inject `createFakeQueue`, `createFakeRabbitmq`, `createFakeWallet`, and deterministic fixtures rather than stubbing everything. Tests cover non-obvious failure paths: duplicate idempotency, insufficient funds, outbox publish failure -> pending row, late publish failure with delivered image, redelivery skip, double finalize, relay retry. This is a stronger testing pattern than shallow mocked unit tests.
   - **Evidence:** `apps/generation-worker/src/test/fakes.ts`, `fixtures.ts`, `setup.ts`; `generate.service.test.ts`; `apps/wallet-service/src/services/wallet.service.test.ts`; `infra/scripts/ensure-test-databases.mjs`.
   - **Classification:** **Fully implemented (for tested slices).**
   - **Limitation:** No e2e broker/queue integration, no CI, and significant untested surfaces (auth, notification, Stripe route, upload/S3) remain.

10. **FAKE_IMAGE_GENERATION mode enables local generation-flow testing without LLM calls.**
    - **Finding:** When `FAKE_IMAGE_GENERATION=true`, worker uses a small in-code PNG, uploads to S3 when storage configured (or uses a placeholder URL otherwise), generates a fake interaction ID, and runs through the same finalization/outbox path. This lets the full queue/billing/message state machine be exercised locally without paid provider calls.
    - **Evidence:** `apps/generation-worker/src/config.ts`; `src/index.ts` warning; `src/modules/generate/generate.service.ts` fake branch.
    - **Classification:** **Fully implemented (dev/test convenience).**
    - **Limitation:** Not a production feature; placeholder URL fallback when S3 unset should not be mistaken for real deliverable storage. No tests for the real Gemini adapter path in Vitest (manual eval only).

---

# E. Technology and responsibility matrix

| Technology | Where / role in actual implementation | Evidence | Classification / limitations |
|---|---|---|---|
| **TypeScript + Node.js** | Primary language/runtime across frontend, gateway, services, shared packages; ES modules; Node `>=20.19.0` in root package. | `package.json`; `tsconfig.base.json`; `apps/*/package.json`; `infra/docker/Dockerfile.template` uses `node:22-alpine`. | Fully implemented. |
| **React + Vite + Tailwind CSS + Zustand** | Frontend SPA UI, client-side state stores, polling for job/message terminal states, wallet refresh, auth/session/payment UI. | `apps/frontend/src/lib/api-client.ts`; `stores/chat-store.ts`; `stores/wallet-store.ts`; frontend components. | Fully implemented; only selected communication/state paths audited. |
| **PNPM workspaces + Turborepo** | Monorepo package resolution (`packages/*`, `apps/*`), root scripts, task graph/caching/dependency ordering. | `pnpm-workspace.yaml`; root `package.json`; `turbo.json`. | Fully implemented; `turbo-dep.json`/`turbo-dry.json` exist as inspection artifacts (not runtime). |
| **Fastify** | HTTP framework for API gateway, auth-service, wallet-service, generation-worker, notification-service; plugins for auth/errors/multipart/CORS. | `apps/*/src/app.ts`, `index.ts`, plugins/routes; `apps/api-gateway/package.json` includes `@fastify/cors`, `@fastify/multipart`; worker upload routes. | Fully implemented. |
| **PostgreSQL + Prisma** | Service-owned schemas/DBs; transactional wallet ledger; generation models/sessions/messages/jobs/outbox; auth users/OTPs; test DBs. Local Compose postgres:16 with init SQL. | `apps/*/prisma/schema.prisma`; `apps/*/src/db/index.ts`; `docker-compose.yml`; `infra/scripts/init-databases.sql`; `ensure-test-databases.mjs`. | Fully implemented (logical per-service ownership); physical isolation/replication unverified; `notification_db` unused. |
| **RabbitMQ + amqplib** | Integration event bus: durable topic exchange `platform.events`, durable queues/bindings, manual ack consumer wrapper, publish persistent JSON envelopes. Used for OTP/user/generation/wallet-purchase events. | `packages/rabbitmq-client/src/index.ts`; `packages/messaging-contract/src/index.ts`; `infra/scripts/bootstrap-rabbitmq.mjs`; publishers/consumers in auth/wallet/worker/notification. | Partially implemented reliability: no confirms/retry/DLQ/prefetch/dedupe; `generation.worker` binding unused; gateway RabbitMQ config/deps unused. |
| **Redis + BullMQ** | Async job queue `image-generation` for background generation; Worker concurrency 2, attempts 3, exponential backoff 2000 ms, stable jobId; separate Redis connection for Worker. | `apps/generation-worker/src/queue/generation.queue.ts`; `generation.worker.ts`; `queue/redis.ts`; `src/index.ts`; `docker-compose.yml`. | Fully implemented for generation; single local Redis; no real Redis/BullMQ tests found. |
| **AWS S3 (@aws-sdk/client-s3, presigner)** | Generated image storage, reference/template uploads, object reads for multimodal refs, URL/key normalization, presigned helper methods. | `apps/generation-worker/src/storage/*`; `modules/uploads/*`; `modules/generate/generate.service.ts`; `src/config.ts`. | Fully implemented core; presigned routes unverified; external bucket/IAM unverified; no local S3 service in Compose. |
| **Gemini Interactions API (@google/genai)** | Implemented image-generation provider: Interactions `create`, response_format wire fields, `previous_interaction_id`, multimodal input from reference images, interaction ID persistence for continuity. | `apps/generation-worker/src/providers/gemini/*`; `src/modules/generate/generate.service.ts`; `src/modules/generate/finalize.ts`; `evals`. | Fully implemented for Gemini path; external quality/cost/latency unverified except manual eval harness. |
| **OpenAI SDK** | Used for prompt enhancement chat completions (`gpt-5-mini` default configurable) and an image adapter placeholder. | `apps/generation-worker/src/providers/openai/prompt-enhancer.ts`; `openai.client.ts`; `openai.image-adapter.ts`; `modules/enhance/enhance.service.ts`; `config.ts`. | Prompt enhance implemented; image generation adapter **not implemented** (throws 501). |
| **Stripe SDK** | Wallet customer/Checkout Session creation, hosted checkout URL, raw-body webhook signature verification, completed/expired/async-failed handling, idempotent coin purchase credit. | `apps/wallet-service/src/services/checkout.service.ts`; `webhook.service.ts`; `routes/webhook.ts`; `wallet.service.ts`. | Implemented core; non-atomic notification publish; refunds/disputes/paid webhook tests not found. |
| **JWT (`jsonwebtoken`) + bcryptjs** | Gateway/auth token signing/verification; auth password/OTP bcrypt hashing (10 rounds); shared `JWT_SECRET`; role claims. | `apps/api-gateway/src/plugins/auth.ts`; `apps/auth-service/src/services/password.service.ts`, `token.service.ts`; auth plugins. | Implemented basics; shared secret, downstream header trust, no rate limiting/revocation. |
| **Zod** | Service env config validation via `@platform/config`; schema exports; shared base schema (`NODE_ENV`, `PORT`, `LOG_LEVEL`). | `packages/config/src/index.ts`; app `config.ts` files. | Fully implemented for env validation; RabbitMQ event payloads not runtime-validated. |
| **Pino / @platform/logger** | Structured logging factory with service+level; used across services for lifecycle, generation, publish, and error logs. | `packages/logger/src/index.ts`; app entrypoints/services. | Implemented basic logging; no tracing/metrics backend verified. |
| **Nodemailer / SMTP** | Notification service sends emails for 6 event handlers; SMTP verify at startup; MailHog in local Compose. | `apps/notification-service/src/services/mail.service.ts`; `handlers/*.ts`; `consumers/notification-events.consumer.ts`; `docker-compose.yml`. | Implemented mail delivery path; no retries/DLQ/dedupe/persistence; SMTP verify failure blocks startup. |
| **Vitest** | Unit/integration tests for wallet service, generation worker, gateway proxy; real Postgres test DBs with truncation, fake queues/wallet/RabbitMQ. | `*.test.ts` files; `test/setup.ts`, `fakes.ts`, `fixtures.ts`, `helpers.ts`; test scripts in app manifests. | Implemented for selected slices; no CI config found; auth/notification/Stripe/upload/integration tests absent. |
| **Docker Compose / Dockerfile template** | Compose provisions local PostgreSQL 16, RabbitMQ 3.13-management, Redis 7, MailHog only; app service block commented. Generic multi-stage Node Dockerfile template with placeholder `<service-name>`. `infra/k8s` only `.gitkeep`. | `docker-compose.yml`; `infra/docker/Dockerfile.template`; `infra/k8s/.gitkeep`. | **Infrastructure scaffolding only / deployment not wired**; no production manifests, no CI pipeline found. |
| **Golden eval harness (tsx script)** | Manual 14-case Gemini evaluation + proof-pack zip; uses production prompt assembly; not in CI. | `apps/generation-worker/scripts/eval-golden.ts`; `evals/README.md`; `infra/scripts/pack-eval-proof.mjs`; root scripts. | Implemented manual QA tool; costs money/requires real API key; structural checks + manual review only. |

---

# F. Architecture gaps and technical debt

> These are limitations/gaps, not achievements. They are separated deliberately so CV claims stay honest.

| Severity | Gap / technical debt | Evidence | Impact and classification |
|---|---|---|---|
| **High** | **RabbitMQ consumer drops failed messages permanently.** Handler/JSON errors call `nack(message, false, false)` with no requeue, retry, DLX/DLQ; no prefetch set; no consumer dedupe on `eventId`/`messageId`. | `packages/rabbitmq-client/src/index.ts` (`consume` catch at lines ~53-60); no DLX/retry config found in bootstrap/Compose. | Wallet capture/release failure, conflict, or SMTP failure is lost; reservation can remain held; notifications lost/repeated. Related feature: **Partially implemented** reliable messaging. |
| **High** | **Publisher has no broker confirms; outbox relay marks published without confirmation.** | `packages/rabbitmq-client/src/index.ts` uses `createChannel`, `channel.publish` without confirm; `apps/generation-worker/src/lib/outbox.ts` updates `publishedAt` after `publish` resolves. | A broker/connection failure can lose an event while DB says published; intended at-least-once is not strongly guaranteed. **Partially implemented** outbox guarantees. |
| **High** | **Outbox relay concurrency and retention gaps.** No row locking/claim; immediate `relayOutbox` calls can overlap with scheduled ticks and multi-instance relays; after 20 attempts only logs warn; no DLQ/replay/pruning. | `apps/generation-worker/src/lib/outbox.ts` (`findMany` then update; `WARN_AFTER_ATTEMPTS=20`); `generate.service.ts` `tryRelayOutbox`. | Duplicate publishes under overlap; leak of published rows; failed rows can retry indefinitely without operator replay tooling. **Partially implemented.** |
| **High** | **Non-atomic/irrecoverable direct events outside outbox.** Auth OTP/registered, wallet purchase completed/failed, and prompt-enhance events publish directly outside DB transaction/outbox. | `signup.controller.ts`, `verify-otp.controller.ts`, `admin-register.controller.ts`; `webhook.service.ts` (`handleCheckoutCompleted`, `handleCheckoutFailed`); `enhance.service.ts`. | Lost OTP/welcome/receipt/terminal events on publish failure; Stripe retry after credit sees `credited:false` and skips receipt publish; no replay. **Partially implemented** transactionally consistent event publishing. |
| **High** | **Stranded reservations / incomplete failure recovery.** Synchronous reserve precedes enqueue; crash or failure after reserve (or after status update) can leave coins reserved. `finalizeJobFailure` is invoked via `void` in `generation.worker.ts`; no periodic stale-job/reservation sweeper found. | `generate.service.ts` reserve/status/enqueue path; `queue/generation.worker.ts` failed listener; `finalize.ts`; absence of sweeper job/route in inspected source. | Wallet can hold user coins indefinitely without delivered image; operational reconciliation is manual/unimplemented. **Partially implemented.** |
| **High** | **Trusted internal-header authentication boundary.** `wallet-service` and `generation-worker` authenticate solely from `X-User-*` headers; `auth-service` prefers `X-User-*` before JWT. Shared `JWT_SECRET` used by gateway/auth. | `apps/wallet-service/src/plugins/auth.ts`; `apps/generation-worker/src/plugins/auth.ts`; `apps/auth-service/src/plugins/auth.ts`; app config. | Safe only if services are network-isolated behind gateway; direct access allows impersonation if reachable. No mTLS/service auth found. **Partially implemented security boundary.** |
| **High** | **Prompt-enhance state/event inconsistency.** Publishes `generation.completed` before updating DB to `captured`; subsequent DB failure enters catch, marks failed, and attempts `generation.failed`. No outbox. | `apps/generation-worker/src/modules/enhance/enhance.service.ts` lines ~80-135. | Wallet conflict logic prevents double settlement (first terminal wins), but DB can report `failed` while coins captured; both terminal events can be emitted; notification skips enhance emails anyway. **Partially implemented.** |
| **Medium-High** | **Notification delivery has no retry, idempotency, persistence, or health inclusion.** SMTP failure drops event; duplicate events send duplicate emails; service requires unused `DATABASE_URL`; startup depends on `mail.verify()`; omitted from Compose/relevant health aggregation. | `apps/notification-service/src/index.ts`; `consumers/notification-events.consumer.ts`; `services/mail.service.ts`; `config.ts`; `package.json`; gateway `routes/health.ts`. | At-most-once on failures and at-least-once duplicates; no delivery audit/replay. **Partially implemented.** |
| **Medium-High** | **No gateway resilience/security controls for abuse or downstream failures.** Proxy `fetch` has no timeout/retry/circuit breaker/rate limit; `/health` always reports top-level status `"ok"` even if services report unavailable, and excludes notification; frontend polling only. | `apps/api-gateway/src/lib/http-client.ts` (`proxyJson` fetch without timeout; `checkServiceHealth` has 3 s timeout); `routes/health.ts`; frontend `chat-store.ts` polling. | Slow/hanging downstream can hold gateway requests; no load shedding/rate limiting; health endpoint can mislead operators. **Planned/not implemented** additional resilience controls. |
| **Medium** | **Operational/deployment maturity is early-stage.** Compose provisions only infrastructure with app blocks commented; only generic `Dockerfile.template`; `infra/k8s` empty; no CI workflow found; localhost URLs/static config; no service discovery or secrets manager. | `docker-compose.yml`; `infra/docker/Dockerfile.template`; `infra/k8s/.gitkeep`; app `.env`/config patterns; no `.github` workflow found. | Repository does not demonstrate production deployment, auto-scaling, rolling updates, or reproducible CI/CD. **Infrastructure mostly planned/not wired; unverified beyond repo.** |
| **Medium** | **Provider coverage and reliability limitations.** OpenAI image adapter throws 501; only Gemini usable for image generation; no provider fallback/routing/circuit breaker; prompt enhance is synchronous OpenAI call in HTTP request; provider latency/cost not instrumented outside manual eval. | `apps/generation-worker/src/providers/openai/openai.image-adapter.ts`; `providers/index.ts`; `enhance.service.ts`; `scripts/eval-golden.ts`. | Single-provider dependency risk; escalation/cost/latency handling unverified. **Partial provider abstraction; planned/not implemented multi-provider execution.** |
| **Medium** | **Stale/dead surfaces and configuration drift.** Gateway `/api/history*` proxies to worker routes not registered; `generation.requested` contract/binding/queue has no publisher or consumer; gateway carries RabbitMQ config/deps unused; notification `DATABASE_URL` unused; `notification_db` created but unused. | `apps/api-gateway/src/routes/history.ts`; `apps/generation-worker/src/app.ts`; `infra/scripts/bootstrap-rabbitmq.mjs`; `packages/messaging-contract/src/index.ts`; `README` vs actual routes; configs. | Confusing API/ops surface; requests to dead route fail downstream; unused resources create drift/confusion. **Configured but unused / dead surface.** |
| **Medium** | **Event contract validation/versioning gaps.** TypeScript types only; inbound JSON cast without runtime schema; no event version field; no inbox/idempotency check on event IDs in consumers (wallet dedupes domain-side, notification does not). | `packages/messaging-contract/src/index.ts`; `packages/rabbitmq-client/src/index.ts`; wallet/notification consumers. | Schema drift can fail handlers at runtime and be dropped by nack policy; duplicate deliveries are not generically suppressed. **Partially implemented contracts; no runtime enforcement.** |
| **Medium** | **Auth/security hardening gaps.** Shared static JWT secret, plain equality admin invite check, no rate limiting/brute-force protection found; OTP/PII carried in RabbitMQ event payloads; local broker default guest/guest in Compose; no refresh/revocation. | auth controllers/plugins; `packages/rabbitmq-client`; Compose; `signup.controller.ts`; gateway routes. | Increased risk if exposed beyond trusted local dev; requires secret management/rotation/network controls not present in repo. **Partially implemented security baseline.** |
| **Medium** | **Data lifecycle/cleanup gaps.** No outbox pruning; no idempotency-key cleanup/TTL; no notification persistence/log; no stale reservation sweep; no S3 object lifecycle found. | `prisma/schema.prisma`; `outbox.ts`; `wallet.service.ts`; notification service; storage service. | Long-term data growth and orphaned resources; operational recovery is manual. **Planned/not implemented lifecycle maintenance.** |
| **Medium** | **Testing/CI gaps.** No CI pipeline found; tests cover wallet, generation-service slices, gateway proxy; absent auth, notification, Stripe webhook, upload/S3, real RabbitMQ/BullMQ integration, full e2e, frontend; eval is manual and paid. | Test inventory via grep; `package.json`; `evals/README.md`. | Regression risk in untested modules and cross-service paths; correctness evidence is partial. **Coverage partially implemented.** |
| **Low-Medium** | **Single shared local infrastructure and monolith-like worker process.** Compose has one Postgres/RabbitMQ/Redis/MailHog; `generation-worker` bundles HTTP API + BullMQ Worker + outbox relay; no observed caching layer. | `docker-compose.yml`; `apps/generation-worker/src/index.ts`. | Local prototype convenience, not production HA/topology; scaling worker independently not wired. Do not claim production scalability/HA. **Not implemented** beyond local Compose. |
| **Low** | **Architectural patterns not present: CQRS, event sourcing, formal Saga, outbox everywhere.** | Pattern inspection across apps/packages. | These are not automatically required for current scope, but must not be claimed as implemented; settlement is partial orchestration + event choreography with idempotent consumers. **Planned or not implemented.** |

---

# G. CV-ready achievements

## G.1 Five strong architectural bullets

- **Architected a TypeScript microservices monorepo** (pnpm workspaces + Turborepo) spanning an API gateway, auth service, wallet service, generation worker, notification service, and React SPA, with separate Prisma schemas and logical database-per-service ownership over PostgreSQL and no cross-service database access.
- **Designed a hybrid synchronous/asynchronous communication model:** thin Fastify API Gateway with JWT edge authorization and correlation/identity propagation; synchronous HTTP for intake and wallet reservation; RabbitMQ topic-exchange integration events for side effects; and Redis/BullMQ for deferred image-generation work.
- **Implemented an idempotent coin-ledger billing architecture** using Prisma transactions, unique operation keys (`reserve`, `capture`, `release`, `purchase`, `welcome_bonus`), capture/release conflict rules, and a synchronous reservation workflow coordinated with asynchronous settlement events.
- **Built a failure-aware generation workflow** combining a persisted job/message model, client idempotency keys, BullMQ retry/backoff/concurrency, compare-and-set terminal finalization, and a transactional outbox for normal generation completion/failure events.
- **Integrated a stateful, provider-abstracted AI pipeline** around Gemini Interactions with persisted interaction IDs for multi-turn continuity, versioned preference-aware prompt assembly, multimodal S3 reference images, and a manual golden-set evaluation/proof-pack workflow for output quality checks.

## G.2 Five implementation/feature bullets

- **Implemented transactional wallet operations and duplicate protection** in `wallet-service`: `reserveCoins`, `captureCoins`, `releaseCoins`, `creditPurchase`, and `creditWelcomeBonus` use Prisma transactions and unique idempotency keys; tested against real PostgreSQL for duplicate capture, release conflicts, insufficient balance, and no-op release.
- **Implemented asynchronous image generation end to end:** request validation, persisted user/assistant messages and `GenerationJob`, sync coin reservation, BullMQ enqueue with stable `jobId` (3 attempts, exponential backoff, concurrency 2), Gemini image generation, S3 upload, and atomic finalization with message/session state and outbox event creation.
- **Implemented stateful multi-turn Gemini generation** with `previous_interaction_id` continuation stored on assistant messages and promoted to session head, first-turn base-system-plus-preferences prompt assembly versus minimal follow-up input, and server-side validation of model visibility, supported aspect ratio/resolution, preference options, and prompt length.
- **Implemented Stripe payment processing with webhook security:** isolated raw-body Fastify scope, `Stripe-Signature` verification via `stripe.webhooks.constructEvent`, hosted Checkout session creation with customer mapping, idempotent purchase crediting, checkout status transitions, and wallet purchase notification events.
- **Implemented a differentiated verification workflow:** Vitest suites against resettable real PostgreSQL test databases with injected fake queue/RabbitMQ/wallet adapters (covering outbox retry, double-finalize, failed-publish, delivered-image reconciliation, and idempotency edge cases), plus a 14-case manual Gemini golden-eval runner/proof-pack builder using production prompt assembly.

## G.3 Three concise project descriptions for a CV

1. **ThumbCraft AI — AI Thumbnail Generation Platform (Full-stack / Distributed Systems):** Built a TypeScript monorepo SaaS platform using React, Fastify, PostgreSQL/Prisma, RabbitMQ, Redis/BullMQ, AWS S3, Stripe, and Gemini/OpenAI APIs. Implemented a thin API Gateway with JWT auth, service-owned databases, an idempotent coin wallet with Stripe Checkout, and an asynchronous image-generation pipeline with transactional outbox and evidence-oriented tests/evaluations.

2. **ThumbCraft AI — Backend Architecture & Payments Focus:** Designed and implemented Node.js/Fastify microservices with logical database-per-service, synchronous wallet quote/reserve HTTP flows, and RabbitMQ integration events for wallet settlement and notifications. Built idempotent transactional coin ledger operations, signature-verified Stripe webhooks, compare-and-set job finalization, and a retrying outbox relay for generation terminal events.

3. **ThumbCraft AI — Generative AI Pipeline Focus:** Implemented a stateful thumbnail-generation workflow over Gemini Interactions with persisted interaction IDs, versioned preference/prompt assembly, multimodal S3 reference images, BullMQ retries/backoff, and S3 output storage. Added server-side validation, correlation-ID logging, real-Postgres Vitest tests with injected queue/billing/RabbitMQ fakes, and a manual golden-set evaluation harness with proof-pack output.

## G.4 Claims to avoid in CV/interviews

- Do **not** claim "production-grade", "highly available", "horizontally scalable", "event-sourced", "CQRS", "formal Saga", "end-to-end exactly-once", "distributed transactions", "Kubernetes deployment", or "CI/CD implemented": none are present/verified in the repository.
- Say **"partial transactional outbox for normal image-generation terminal events"**, not "outbox for all events."
- Say **"supported by manual golden-set evaluations and selected real-DB integration tests"**, not "continuously evaluated in CI" or "benchmarked accuracy/latency."
- Say **"logical database-per-service with no cross-service DB access"**, not "physically isolated production databases."
- Say **"RabbitMQ integration events with durable queues and manual ack"**, while noting in interviews that retries/DLQ/publisher confirms and full consumer dedupe are not yet implemented.
- Say **"Gemini image-generation integration implemented; OpenAI image adapter is a placeholder"**; prompt enhancement OpenAI path is implemented separately.

---

**End of audit.** Baseline source/config files were not modified; only this report (`ENGINEERING_AUDIT.md`) was added in the project root.
