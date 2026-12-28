# ThumbCraft Architecture & Inter-Service Communication Audit

**Audit baseline:** clean `main` at commit `3c63b44` (read-only static inspection). Gitignored generated/build artifacts were excluded from conclusions. No runtime fault injection, production manifests, or external infrastructure configuration were available, so anything beyond the tracked source/config is identified as unverified. **No source files were modified.**

---

## 1. Architecture Overview

### What architecture is actually implemented?

ThumbCraft is an **early-stage hybrid distributed microservices system**:

- **Synchronous HTTP request/response** through a thin **API Gateway/BFF** for client-facing operations.
- **Synchronous service-to-service HTTP** from `generation-worker` to `wallet-service` for billing quote/reserve/release.
- **Asynchronous integration events over RabbitMQ** for side effects: wallet credits/capture/release, welcome bonuses, and email notifications.
- **Asynchronous background jobs over BullMQ/Redis** for image generation. This is separate from RabbitMQ.
- **Logical database-per-service** using one local PostgreSQL instance in development, with separate databases and no cross-service database access.
- A **partial transactional outbox** only in `generation-worker` for terminal events of normal image-generation jobs.

### Is this a modular monolith or distributed microservices?

It is **not a modular monolith** in its implemented runtime structure:

- Each backend service is a separate Node/Fastify process with its own package, port, database URL, and build/start scripts.
- Services communicate over the network using HTTP or RabbitMQ; there are no in-process cross-service imports or shared database tables.
- `auth-service`, `wallet-service`, and `generation-worker` each use their own Prisma schema/database (`auth_db`, `wallet_db`, `generation_db`).

It is also **not a fully hardened production microservices platform**:

- It is a single pnpm/Turbo monorepo with shared workspace packages (`config`, `errors`, `logger`, `messaging-contract`, `rabbitmq-client`).
- `JWT_SECRET` is shared by `api-gateway` and `auth-service`; downstream services trust gateway-injected `X-User-*` headers rather than verifying JWTs themselves.
- `generation-worker` combines three runtime roles in one deployable: HTTP API, BullMQ worker, and outbox relay.
- `docker-compose.yml` runs only infrastructure (`postgres`, `rabbitmq`, `redis`, `mailhog`); all application service blocks are commented out.
- Local development uses `turbo run dev` with static localhost URLs. No active Kubernetes manifests, service discovery, or production deployment definitions were found. `notification_service` is not included in gateway health checks.
- A tracked `legacy backend/` directory exists but is outside the pnpm workspace and not used by any current app.

### High-level architecture

```mermaid
flowchart LR
  subgraph Client["Client"]
    FE["Frontend SPA<br/>React/Vite, port 5173<br/>axios"]
  end

  subgraph Services["Application services - separate Node processes"]
    GW["api-gateway :3000<br/>Fastify HTTP proxy/BFF<br/>JWT verification, correlation ID"]
    AUTH["auth-service :3001<br/>Users, OTP, JWT issuer"]
    WALLET["wallet-service :3002<br/>Wallet ledger, Stripe, AMQP consumer"]
    GEN["generation-worker :3003<br/>HTTP API + BullMQ worker<br/>+ outbox relay"]
    NOTIF["notification-service :3004<br/>AMQP consumer + SMTP"]
  end

  subgraph Infra["Shared infrastructure - one local instance each"]
    PG[("PostgreSQL 16<br/>auth_db | wallet_db<br/>generation_db | unused notification_db")]
    RMQ{{"RabbitMQ 3.13<br/>topic exchange platform.events"}}
    REDIS[("Redis 7<br/>BullMQ queue image-generation")]
  end

  subgraph External["External dependencies"]
    STRIPE["Stripe API and webhooks"]
    S3["AWS S3"]
    AI["Gemini and OpenAI APIs"]
    SMTP["SMTP / MailHog"]
  end

  FE -->|"HTTP + Bearer JWT"| GW
  GW -->|"HTTP proxy"| AUTH
  GW -->|"HTTP proxy"| WALLET
  GW -->|"HTTP proxy and multipart"| GEN

  AUTH -->|"SQL to auth_db"| PG
  WALLET -->|"SQL to wallet_db"| PG
  GEN -->|"SQL to generation_db"| PG

  GEN -->|"sync HTTP quote/reserve/release"| WALLET
  WALLET <-->|"HTTPS API and direct signed webhook"| STRIPE
  GEN -->|"HTTPS upload/read"| S3
  GEN -->|"HTTPS provider calls"| AI

  AUTH -->|"AMQP publish"| RMQ
  WALLET -->|"AMQP publish"| RMQ
  GEN -->|"AMQP publish"| RMQ
  RMQ -->|"AMQP consume"| WALLET
  RMQ -->|"AMQP consume"| NOTIF

  GEN -->|"enqueue job"| REDIS
  REDIS -->|"BullMQ deliver job"| GEN
  NOTIF -->|"SMTP"| SMTP
```

---

## 2. Service Inventory

| Deployable | Port / runtime | State and dependencies | Verified responsibilities | Key evidence |
|---|---|---|---|---|
| **frontend** | Vite SPA, port `5173` in local dev | No database. Uses axios to one base URL: API Gateway. | Login/signup/OTP/profile UI; wallet/packages/checkout/payment status; models; sessions/messages; generate and enhance calls; polling `/api/jobs/:jobId` and `/api/sessions/:id/messages` until terminal, then refreshing wallet. | `apps/frontend/src/lib/api-client.ts:69-75,148-253`; `apps/frontend/src/stores/chat-store.ts:212-315,589-762`; `apps/frontend/src/stores/wallet-store.ts:28-44` |
| **api-gateway** | Fastify, port `3000` | No database. Holds URLs for auth, wallet, worker. `RABBITMQ_URL` and RabbitMQ packages exist in config/package but **no RabbitMQ connection or publish/consume is created**. | JWT verification and admin authorization at the edge; injects `X-User-Id/Email/Name/Role` and `X-Correlation-Id`; HTTP reverse proxy for auth, wallet, generation/session/model/gallery/upload/enhance routes; forwards `Idempotency-Key` on generate/enhance; aggregates `/health` for auth, wallet and worker only. | `apps/api-gateway/src/app.ts:20-53`; `plugins/auth.ts:24-97`; `lib/http-client.ts:10-63`; `routes/*.ts`; `config.ts:3-10` |
| **auth-service** | Fastify, port `3001` | Prisma + `auth_db`. Connects to RabbitMQ at startup. No consumer. | Signup creates pending user and hashed OTP; publishes `auth.otp_requested`. Verify OTP marks user verified, returns JWT, publishes `user.registered`. Admin registration creates verified admin, returns JWT, also publishes `user.registered`. Login and profile are DB/JWT only. | `apps/auth-service/src/controllers/signup.controller.ts:33-55`; `verify-otp.controller.ts:34-63`; `admin-register.controller.ts:39-57`; `login.controller.ts:24-25`; `services/otp.service.ts`; `services/user.service.ts` |
| **wallet-service** | Fastify, port `3002` | Prisma + `wallet_db`; Stripe SDK; RabbitMQ consumer and publisher. | Wallet balance; coin packages; quote; synchronous reserve/release; idempotent capture/release; Stripe customer/checkout creation; direct Stripe webhook with raw-body signature verification; purchase crediting and checkout status; publishes purchase events. Consumes `user.registered`, `generation.completed`, `generation.failed`. | `apps/wallet-service/src/index.ts:20-33`; `routes/wallet.ts`; `routes/webhook.ts:26-63`; `services/wallet.service.ts:53-401`; `services/webhook.service.ts:14-228`; `consumers/wallet-events.consumer.ts:18-61` |
| **generation-worker** | Fastify + BullMQ Worker, port `3003` | Prisma + `generation_db`; Redis/BullMQ; RabbitMQ; S3; Gemini/OpenAI SDKs. | HTTP API for models, sessions, messages, jobs, template gallery, uploads, image generation, prompt enhancement. Validates requests, calls wallet quote/reserve synchronously, persists messages/jobs, enqueues BullMQ jobs. Worker executes provider generation, uploads to S3, finalizes DB state, writes outbox terminal events and relays them. Also exposes internal multipart upload endpoints. Runs outbox relay every 5 seconds by default. | `apps/generation-worker/src/index.ts:26-118`; `app.ts:60-93`; `modules/generate/generate.service.ts:69-240,247-604`; `modules/enhance/enhance.service.ts:42-140`; `lib/outbox.ts:30-113`; `queue/generation.worker.ts:17-72` |
| **notification-service** | Fastify, port `3004` | RabbitMQ consumer; nodemailer SMTP transport. Requires `DATABASE_URL` in config, but **no Prisma/DB client or query was found**; `notification_db` is unused. | Consumes six routing keys from `notification.events`; sends OTP, welcome, purchase receipt/failure, and generation completed/failed emails. Skips generation emails for non-`generation` kinds. | `apps/notification-service/src/index.ts:11-29`; `consumers/notification-events.consumer.ts:22-87`; `handlers/*.ts`; `services/mail.service.ts:17-63`; `config.ts:3-12` |
| **Shared packages** | Workspace libraries | No independent deployment | `@platform/config` env schema loader; `@platform/errors`; `@platform/logger`; `@platform/messaging-contract` event keys/queues/payload types; `@platform/rabbitmq-client` RabbitMQ wrapper. | `packages/*/src/index.ts` |
| **Legacy backend** | Not part of workspace/runtime | None verified | Tracked `legacy backend/` files are not referenced by current apps/workspace scripts. Excluded from runtime architecture. | Workspace config; not imported by apps |
| **Shared infrastructure** | Docker Compose locally | PostgreSQL 16, RabbitMQ 3.13, Redis 7, MailHog | Postgres init creates `auth_db`, `generation_db`, `wallet_db`, `notification_db`, plus `generation_test`, `wallet_test`. RabbitMQ and Redis are single local instances. No app containers are active in Compose. | `docker-compose.yml:1-65`; `infra/scripts/init-databases.sql:1-9` |

---

## 3. Communication Matrix

### A. Synchronous HTTP / request-response interactions

| Source service | Destination service | Communication type | Mechanism | Purpose | Source code reference |
|---|---|---|---|---|---|
| Frontend | API Gateway | Synchronous HTTP | Axios to `VITE_API_BASE_URL` (`http://localhost:3000` by default), `Bearer` JWT interceptor, 120 s client timeout | All user-facing API calls; generation polling; wallet refresh | `apps/frontend/src/lib/api-client.ts:69-75,148-253`; `stores/chat-store.ts:212-315` |
| API Gateway | auth-service | Synchronous HTTP | `fetch` JSON proxy via `proxyJson` | `/api/signup`, `/api/login`, `/api/admin/register`, `/api/verify-otp`, `/api/profile`; health check `/health` | `apps/api-gateway/src/routes/auth.ts:9-76`; `lib/http-client.ts:34-52`; `routes/health.ts:9-25` |
| API Gateway | wallet-service | Synchronous HTTP | `fetch` JSON proxy with correlation/user headers | `/api/wallet`, `/api/wallet/packages` (GET/POST/PATCH), `/api/wallet/quote`, `/api/wallet/reserve`, `/api/wallet/release`, `/api/wallet/checkout`, `/api/wallet/payments/:sessionId`, `/api/wallet/transactions`; health check | `apps/api-gateway/src/routes/wallet.ts:17-186`; `routes/health.ts:10-14` |
| API Gateway | generation-worker | Synchronous HTTP | `fetch` JSON proxy or multipart proxy | `/api/models*`, `/api/sessions*`, `/api/sessions/:id/messages`, `/api/template-categories*`, `/api/templates*`, `/api/generate`, `/api/enhance-prompt`, `/api/jobs/:jobId`; `/api/uploads/reference` → `/internal/uploads/reference`; `/api/uploads/template` → `/internal/uploads/template`; health check | `apps/api-gateway/src/routes/models.ts`; `sessions.ts:22-100`; `gallery.ts:27-189`; `generations.ts:26-113`; `enhance.ts:18-43`; `routes/health.ts:10-14` |
| generation-worker | wallet-service | Synchronous HTTP | `WalletClient` using `fetch`, `Content-Type: application/json`, `X-User-*`, `X-Correlation-Id`, and forwarded `Authorization` | `POST /api/wallet/quote`, `/api/wallet/reserve`, `/api/wallet/release`: generation intake; prompt-enhance intake; compensation on enqueue/publish failure | `apps/generation-worker/src/lib/wallet-client.ts:25-95`; `modules/generate/generate.service.ts:115,157-160,191`; `modules/enhance/enhance.service.ts:48-63,127` |
| API Gateway | generation-worker — **dead proxy path** | Synchronous HTTP | `GET /api/history`, `DELETE /api/history`, `DELETE /api/history/:historyId` proxied to worker | Proxied by gateway, but no matching route is registered in `generation-worker/src/app.ts`; requests will fail at the worker | `apps/api-gateway/src/routes/history.ts:13-64`; compare `apps/generation-worker/src/app.ts:60-87` |
| Stripe (external) | wallet-service | Synchronous inbound webhook | Direct `POST /webhooks/stripe`, raw `Buffer` JSON parser, `Stripe-Signature` verified with `stripe.webhooks.constructEvent` | Payment completion, expiry, async failure notifications | `apps/wallet-service/src/routes/webhook.ts:26-63`; `services/webhook.service.ts:14-67` |
| wallet-service | Stripe API (external) | Synchronous HTTPS | Stripe SDK `customers.create`, `checkout.sessions.create` | Create Stripe customer if absent and create hosted checkout session | `apps/wallet-service/src/services/checkout.service.ts:20-33,51-66` |
| External clients / frontend | API Gateway | Synchronous HTTP | CORS-enabled HTTP; JWT checked in gateway preHandlers | Auth boundary; gateway is the only application backend used by the SPA | `apps/api-gateway/src/app.ts:23-53`; `plugins/auth.ts:24-97` |

> **Important security-boundary fact:** `wallet-service` and `generation-worker` authenticate solely from `X-User-*` request headers (`wallet-service/src/plugins/auth.ts`, `generation-worker/src/plugins/auth.ts:9-33`). They do **not** verify the JWT. `auth-service` prefers `X-User-*` headers when present and only falls back to JWT verification (`auth-service/src/plugins/auth.ts:28-38`). This assumes the services are reachable only through the gateway/trusted network.

### B. Asynchronous interactions

| Source service | Destination service | Communication type | Mechanism | Purpose | Source code reference |
|---|---|---|---|---|---|
| auth-service | notification-service | Async event via RabbitMQ | Direct publish to `platform.events`, routing key `auth.otp_requested` → `notification.events` | Send signup OTP email | `auth-service/src/controllers/signup.controller.ts:33-50`; `notification-service/src/handlers/otp-requested.handler.ts:5-24`; `infra/scripts/bootstrap-rabbitmq.mjs:17-28` |
| auth-service | wallet-service and notification-service | Async event via RabbitMQ | Direct publish `user.registered` → separately bound `wallet.events` and `notification.events` | Wallet welcome bonus (`welcome_bonus:{userId}`); welcome email | `auth-service/src/controllers/verify-otp.controller.ts:48-62`; `admin-register.controller.ts:46-57`; `wallet-service/src/handlers/user-registered.handler.ts:6-12`; `notification-service/src/handlers/user-registered.handler.ts:5-22` |
| generation-worker | wallet-service and notification-service | Async event via RabbitMQ | `generation.completed`: outbox relay for normal `kind=generation` jobs (`finalizeCompleted`); direct `publishGenerationCompleted` for `prompt_enhance` | Wallet captures reserved coins; notification sends generation email only when `kind === "generation"` | `generation-worker/src/modules/generate/finalize.ts:46-116`; `lib/outbox.ts:30-75`; `modules/enhance/enhance.service.ts:80-92`; `wallet-service/src/handlers/generation-billing.handler.ts:10-38`; `notification-service/src/handlers/generation-completed.handler.ts:14-48` |
| generation-worker | wallet-service and notification-service | Async event via RabbitMQ | `generation.failed`: outbox relay for normal generation failures; direct `publishGenerationFailed` for prompt-enhance failure | Wallet releases reserved coins; notification sends failure email only for `kind === "generation"` | `generation-worker/src/modules/generate/finalize.ts:127-164`; `modules/generate/generate.service.ts:586-603`; `modules/enhance/enhance.service.ts:103-135`; `wallet-service/src/handlers/generation-billing.handler.ts:40-68`; `notification-service/src/handlers/generation-failed.handler.ts:13-50` |
| generation-worker | Redis/BullMQ → generation-worker Worker | Asynchronous intra-service background queue | BullMQ queue `image-generation`; `jobId` is generation job UUID; attempts 3, exponential backoff 2000 ms, concurrency 2 | Defer image provider execution after HTTP request returns `202` | `generation-worker/src/queue/generation.queue.ts:16-35`; `queue/generation.worker.ts:17-72`; `modules/generate/generate.service.ts:176-184` |
| wallet-service | notification-service | Async event via RabbitMQ | Direct publish `wallet.purchase_completed` on newly credited checkout; direct publish `wallet.purchase_failed` on expired/failed checkout | Send purchase receipt or purchase-failure email | `wallet-service/src/services/webhook.service.ts:135-166,190-223`; `notification-service/src/handlers/purchase-completed.handler.ts:8-29`; `purchase-failed.handler.ts:8-29` |
| *(none)* | *(none)* | Declared RabbitMQ binding only | Routing key `generation.requested` bound to queue `generation.worker` by bootstrap script | **No publisher and no consumer exist in tracked source.** This is an unused/stale topology element. | `infra/scripts/bootstrap-rabbitmq.mjs:16`; `packages/messaging-contract/src/index.ts:8,39-47,88`; no `publish`/`consume` references found elsewhere |
| generation-worker | S3 (external) | Async/HTTPS object storage | AWS SDK upload/download; reference images loaded up to 14 | Store generated images and uploaded reference/template images | `generation-worker/src/storage/*`; `modules/generate/generate.service.ts:410-472,649-674` |
| generation-worker | Gemini / OpenAI (external) | Synchronous HTTPS API calls | Gemini image generation adapter; OpenAI chat completion for prompt enhance; OpenAI image adapter currently throws `501` | Image generation and prompt enhancement | `providers/gemini/*`; `providers/openai/prompt-enhancer.ts`; `providers/openai/openai.image-adapter.ts` |
| notification-service | SMTP/MailHog (external) | Synchronous SMTP | `nodemailer` transport `verify()` at startup, `sendMail` for each handler | Deliver all notification emails | `notification-service/src/services/mail.service.ts:17-63` |
| auth-service, wallet-service, generation-worker | PostgreSQL (own logical DB) | Synchronous SQL via Prisma | Separate `DATABASE_URL` per service; no cross-service DB queries found | Persist service-owned state | Prisma schemas `apps/*/prisma/schema.prisma`; DB init `infra/scripts/init-databases.sql` |

**No asynchronous RabbitMQ RPC/request-reply implementation was found.** RabbitMQ carries one-way events only; background work uses Redis/BullMQ.

---

## 4. RabbitMQ Architecture

### Topology

```mermaid
flowchart LR
  AUTH["auth-service"]
  WALLET["wallet-service"]
  GEN["generation-worker"]
  NOTIF["notification-service"]

  EX{{"topic exchange<br/>platform.events - durable"}}
  QW["queue wallet.events - durable"]
  QG["queue generation.worker - durable"]
  QN["queue notification.events - durable"]

  AUTH -->|"auth.otp_requested"| EX
  AUTH -->|"user.registered"| EX
  WALLET -->|"wallet.purchase_completed<br/>wallet.purchase_failed"| EX
  GEN -->|"generation.completed<br/>generation.failed<br/>outbox or direct"| EX

  EX -->|"user.registered<br/>generation.completed<br/>generation.failed"| QW
  QW --> WALLET

  EX -.->|"generation.requested<br/>declared only - no publisher"| QG
  QG -.->|"no consumer found"| GEN

  EX -->|"auth.otp_requested<br/>user.registered<br/>generation.completed<br/>generation.failed<br/>wallet.purchase_completed<br/>wallet.purchase_failed"| QN
  QN --> NOTIF

  AUTH -.->|"no consume"| AUTH
  GEN -.->|"no RabbitMQ consumer"| GEN
```

Topology is established in two places:

- `packages/rabbitmq-client/src/index.ts:14-18` asserts the durable `platform.events` topic exchange on connect.
- `packages/rabbitmq-client/src/index.ts:43-46` asserts the consumer queue as durable and binds supplied routing keys.
- `infra/scripts/bootstrap-rabbitmq.mjs:14-28` predeclares queue bindings:
  - `wallet.events`: `user.registered`, `generation.completed`, `generation.failed`
  - `generation.worker`: `generation.requested` only
  - `notification.events`: the six auth, user, generation and purchase keys shown above.

### Exchange, queues, publishers, consumers

| Entity | Type / durability | Publisher(s) | Consumer(s) | Verified behavior |
|---|---|---|---|---|
| `platform.events` | Topic exchange, durable | auth-service, wallet-service, generation-worker | None directly; consumers bind queues | All platform events are routed through this single exchange. No alternate exchange or DLX configured. |
| `wallet.events` | Durable queue | Indirectly via exchange | wallet-service only | Receives `user.registered`, `generation.completed`, `generation.failed`. Handlers update wallet ledger. |
| `notification.events` | Durable queue | Indirectly via exchange | notification-service only | Receives six keys. Each consuming service has its own queue, so both wallet and notification receive a copy of `user.registered` and generation events. |
| `generation.worker` | Durable queue, declared by bootstrap only | **None** | **None** | Bound to `generation.requested`, but no tracked source publishes or consumes it. Actual image jobs use BullMQ/Redis queue `image-generation`. |

### Message contract and envelope

Defined in `packages/messaging-contract/src/index.ts`:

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

Publishing properties in `packages/rabbitmq-client/src/index.ts:25-31`:

- Body is UTF-8 JSON of the whole `PlatformEvent`.
- `contentType: "application/json"`
- `persistent: true`
- `messageId: event.eventId`
- `correlationId: event.correlationId`

There is no runtime schema validation of inbound JSON, no event version field, and no consumer check of `messageId` for deduplication.

| Routing key | Payload (verified) | Publisher mechanism | Consumer behavior |
|---|---|---|---|
| `auth.otp_requested` | `email`, `name`, `otp`, `expiresAt` | auth-service `signup` direct publish | notification sends OTP email |
| `user.registered` | `email`, `name` | auth-service `verifyOtp` and admin registration direct publish | wallet credits welcome bonus; notification sends welcome email |
| `generation.requested` | Contract types `modelId`, `type`, `prompt`, `filters`, `inputImageUrl?`, `enhancePrompt`, `coinCost` | **Unused** | **No consumer** |
| `generation.completed` | `kind: "generation" \| "prompt_enhance"`, `imageUrls?`, `enhancedPrompt?`, optional `email`, `name` | generation-worker: outbox relay for generation jobs; direct publish for prompt enhance | wallet captures coins; notification sends email only when `kind === "generation"` |
| `generation.failed` | `kind`, `error`, optional `email`, `name` | generation-worker: outbox relay for generation jobs; direct publish for prompt enhance | wallet releases reserved coins; notification sends email only when `kind === "generation"` |
| `wallet.purchase_completed` | `email`, `name`, `coins`, `packageName`, `stripePaymentId` | wallet-service Stripe webhook direct publish | notification sends receipt email |
| `wallet.purchase_failed` | `email`, `name`, `coins`, `packageName`, `reason` | wallet-service Stripe webhook direct publish | notification sends failure email |

### Acknowledgment, retries, durability and failure handling

**Durability / persistence**

- Exchange, queues, and published messages are configured durable/persistent. This protects messages while held in RabbitMQ, subject to broker storage.

**Acknowledgment mode**

- Manual ack: `channel.consume` callback runs the async handler, then calls `this.channel.ack(message)` only after the handler resolves (`packages/rabbitmq-client/src/index.ts:48-60`).
- On any handler error or JSON parse error, it calls `nack(message, false, false)`:
  - `requeue = false`
  - No dead-letter exchange or retry topology is configured
  - Result: failed messages are **dropped**.
- There is no `prefetch`/QoS setting, so many unacked messages can be delivered concurrently.

**Publish guarantees**

- Uses a regular `amqplib` `Channel` (`createChannel`), not a `ConfirmChannel`.
- No publisher confirms, no `mandatory` handling, and no broker-confirm wait.
- `publish()` resolves after writing to the channel; a broker/connection failure immediately after can lose the message even though the caller continues successfully.

**Retry / DLQ**

- No RabbitMQ retry queues, backoff, TTL, or DLX/DLQ exist.
- The only retry mechanism is the generation-worker outbox scheduler for normal generation terminal events.
- Auth and wallet webhook events have no retry mechanism after a failed publish.
- Failed notification sends are dropped on the first error.

**Idempotency and duplicate protection**

| Handler / path | Protection found | Limitation |
|---|---|---|
| Wallet welcome bonus | Unique transaction key `welcome_bonus:{userId}`; existing check before transaction | Duplicate event is ignored; concurrent duplicate depends on unique constraint retry logic |
| Wallet reserve | Unique transaction key `reserve:{jobId}`; pre-check plus unique constraint catch | Duplicate reserve returns idempotent result |
| Wallet capture | `capture:{jobId}`; if `release:{jobId}` already exists throws `CONFLICT` | Duplicate capture returns idempotent; first terminal transaction wins |
| Wallet release | `release:{jobId}`; if `capture:{jobId}` exists throws `CONFLICT`; missing reserve is no-op | Duplicate release returns idempotent |
| Wallet purchase | Unique `stripePaymentId` and `purchase:{stripePaymentId}` | Duplicate Stripe delivery returns `credited:false` |
| Generation job / outbox | `GenerationJob.idempotencyKey` unique; `generation_outbox.job_id` unique; CAS status update in finalize transaction | Duplicate BullMQ processing is skipped/reconciled for terminal jobs |
| notification-service | **None** | Duplicate delivery causes duplicate email; no persisted event log |
| auth-service publish | **None** | Repeated HTTP request can create new OTP/user-visible behavior; no outbox |
| RabbitMQ `messageId` / `eventId` | Not checked by consumers | No generic inbox/deduplication layer |

### Transactional Outbox: actual scope

Implemented only in `generation-worker` for terminal events of normal `kind = "generation"` jobs:

- `finalizeCompleted` and `finalizeFailed` run a Prisma transaction that:
  1. Compare-and-set job status (`NON_TERMINAL` -> `captured` or `failed`).
  2. Update assistant/session fields.
  3. Insert a `generation_outbox` row with `id = event.eventId`, unique `jobId`, routing key, and full event JSON.
  - Evidence: `apps/generation-worker/src/modules/generate/finalize.ts:46-164`.
- `startOutboxRelay` runs immediately and then every `OUTBOX_RELAY_INTERVAL_MS` (default `5000` ms):
  - Reads up to 50 rows where `publishedAt` is null.
  - Publishes each row.
  - Updates `publishedAt` after publish.
  - On failure increments `attempts`, stores `lastError`, and retries on the next tick.
  - Logs a warning after 20 attempts but keeps retrying; no max attempts or DLQ.
  - Evidence: `apps/generation-worker/src/lib/outbox.ts:30-113`; `config.ts:43`.
- `tryRelayOutbox()` also attempts an immediate publish after finalization/enqueue processing, swallowing relay errors because the row remains durably pending.
- `ensureTerminalEvent` can backfill a completed event for a legacy/stale captured job whose assistant image exists; it is not a general sweeper.

**Outbox gaps verified:**

- Only normal generation terminal events use it. Auth events, wallet purchase events, and prompt-enhance events are direct publishes outside any transaction.
- `relayOutbox` does not claim/lock rows (`findMany` then update). The immediate relay called from request/worker paths and the scheduled relay can overlap, and multiple worker instances would process the same pending rows, causing duplicate publishes.
- Because publishes are not confirmed and `publishedAt` is stamped immediately after `channel.publish`, an event can be marked published while not durably accepted by RabbitMQ.
- No outbox cleanup/pruning was found; rows accumulate.
- Outbox failures beyond 20 attempts are only logged; there is no dead-letter path or operator replay mechanism.

### How RabbitMQ is actually used

RabbitMQ is an **integration-event side-effect bus**, not a job queue, command bus, or RPC transport:

- Auth events trigger welcome bonus and email effects.
- Generation terminal events trigger wallet settlement and generation emails.
- Wallet purchase events trigger receipt/failure emails.
- Real image-generation work is queued and retried through BullMQ/Redis (`image-generation`), not RabbitMQ.
- The `generation.requested` binding is unused topology/contract residue at this commit.

---

## 5. Business Workflow Diagrams

> **Full implementation details below precede recommendations.** Frontend never calls RabbitMQ or services directly; every user request goes through API Gateway.

### 5.1 Authentication, OTP, authorization and registration fan-out

**Initiator:** frontend. **Synchronous:** frontend → gateway → auth/wallet/worker. **Asynchronous:** auth → RabbitMQ → wallet and notification. **Failure characteristics:** DB writes happen before direct event publish; if publish fails, the HTTP request errors after committing local state, and the event is lost. Signup commit is not atomic with OTP publish; verify-otp commit is not atomic with `user.registered` publish. Login emits no event. Admin registration also publishes `user.registered`, so it also triggers the wallet bonus and welcome email flow.

```mermaid
sequenceDiagram
  autonumber
  participant FE as Frontend SPA
  participant GW as API Gateway
  participant AUTH as auth-service
  participant ADB as auth_db
  participant RMQ as RabbitMQ
  participant W as wallet-service
  participant WDB as wallet_db
  participant N as notification-service
  participant SMTP as SMTP

  FE->>GW: POST /api/signup
  GW->>AUTH: HTTP proxy /api/signup
  AUTH->>ADB: create pending user and hashed OTP
  AUTH-)RMQ: publish auth.otp_requested directly
  RMQ-)N: notification.events copy
  N->>SMTP: send OTP email
  AUTH-->>GW: 200 verification OTP sent
  GW-->>FE: 200

  FE->>GW: POST /api/verify-otp
  GW->>AUTH: HTTP proxy /api/verify-otp
  AUTH->>ADB: validate OTP and mark email verified
  AUTH-)RMQ: publish user.registered directly
  RMQ-)W: wallet.events copy
  W->>WDB: creditWelcomeBonus with key welcome_bonus:userId
  RMQ-)N: notification.events copy
  N->>SMTP: send welcome email
  AUTH-->>GW: 200 JWT and user
  GW-->>FE: 200 JWT and user

  FE->>GW: Protected requests with Bearer JWT
  GW->>GW: verify JWT and add X-User-* and correlation ID
  GW->>W: proxy with X-User-* headers
  GW->>AUTH: proxy profile with X-User-* and Authorization
  Note over GW,AUTH: wallet and generation-worker trust X-User-* headers without JWT verification. auth-service prefers X-User-* headers and falls back to JWT.
```

**Related verified details:**

- Signup flow: `signup.controller.ts:33-55` creates pending user/OTP, then publishes; any publish error escapes as request error.
- Verify OTP flow: `verify-otp.controller.ts:34-63` verifies and marks user, creates token, then publishes `user.registered`.
- Admin flow: `admin-register.controller.ts:39-57` creates verified admin and publishes the same `user.registered`.
- Login: `login.controller.ts:24-25` authenticates and signs a JWT; no event.
- Authorization: gateway `plugins/auth.ts:24-97`; downstream header trust in `wallet-service/src/plugins/auth.ts` and `generation-worker/src/plugins/auth.ts:9-33`.
- Wallet bonus: `wallet.service.ts:320-350`; notification welcome handler: `notification-service/src/handlers/user-registered.handler.ts`.

### 5.2 Image generation happy path and wallet capture

**Initiator:** frontend `POST /api/generate` through gateway to generation-worker HTTP API. **Synchronous dependencies in the async workflow:** worker synchronously calls wallet `quote` and `reserve` before returning `202`; if wallet is unavailable or reserve fails, request fails. **Asynchronous:** BullMQ/Redis job execution; RabbitMQ outbox event drives wallet capture and notification. **Completion communication:** frontend polls job/message HTTP endpoints; there is no push channel.

```mermaid
sequenceDiagram
  autonumber
  participant FE as Frontend SPA
  participant GW as API Gateway
  participant API as generation-worker HTTP API
  participant W as wallet-service
  participant GDB as generation_db
  participant Q as Redis BullMQ queue
  participant WK as generation-worker BullMQ Worker
  participant EXT as Gemini API and S3
  participant RMQ as RabbitMQ
  participant N as notification-service

  FE->>GW: POST /api/generate with JWT and Idempotency-Key
  GW->>API: HTTP proxy /api/generate
  API->>W: sync HTTP POST /api/wallet/quote kind=generation
  W-->>API: coinCost
  API->>GDB: create user message, assistant message, GenerationJob status=created
  API->>W: sync HTTP POST /api/wallet/reserve jobId amount
  W->>W: Prisma transaction balanceCoins-=amount reservedCoins+=amount create reserve:jobId
  W-->>API: reserved
  API->>GDB: update job reserved then processing and assistant processing
  API->>Q: add image-generation job with jobId, attempts=3, backoff=2000ms
  API-->>GW: 202 job with billing reserved_then_capture_via_event
  GW-->>FE: 202 job and messages

  Q--)WK: processQueuedJob under concurrency=2
  WK->>GDB: load job, messages, model, session
  WK->>EXT: provider.generate then uploadBuffer to S3
  EXT-->>WK: imageUrl, mimeType, interactionId
  WK->>GDB: one transaction compare-and-set job to captured, complete assistant, update session head, insert outbox row
  WK->>RMQ: relay outbox immediately and on 5s timer - publish generation.completed

  RMQ--)W: wallet.events copy
  W->>W: captureCoins reservedCoins-=amount create capture:jobId
  RMQ--)N: notification.events copy
  N->>N: send generation-completed email only when kind is generation

  loop Frontend polling until terminal status
    FE->>GW: GET /api/jobs/:jobId
    GW->>API: HTTP proxy
    API->>GDB: read job and assistant message
    API-->>FE: job status and assistant message
  end

  FE->>GW: GET /api/wallet after terminal status
  GW->>W: HTTP proxy
  W-->>FE: balanceCoins and reservedCoins
```

**Verified notes and synchronous coupling:**

- HTTP path: `generate.controller.ts:26-43`; `generate.service.ts:69-240`.
- Model/session validation precedes quote; user/assistant messages and `GenerationJob(created)` are persisted before the reserve call (`generate.service.ts:115-154`).
- Reserve is a synchronous HTTP call; wallet transaction moves coins from `balanceCoins` to `reservedCoins` and records a reserve transaction (`wallet.service.ts:53-146`).
- Job status moves to `reserved`, then `processing`; assistant message moves to `processing`; then BullMQ enqueue occurs (`generate.service.ts:156-184`). If enqueue throws, synchronous compensation releases the wallet reservation and attempts to mark job `released` (`generate.service.ts:185-199`).
- BullMQ queue config: `image-generation`, `attempts: 3`, exponential backoff `2000` ms, remove counts, concurrency 2 (`generation.queue.ts:16-25`; `generation.worker.ts:17-36`).
- Provider execution and S3 upload occur in `processQueuedJob` (`generate.service.ts:376-500`). The OpenAI image adapter currently returns `501`; Gemini adapter is the implemented provider path; `FAKE_IMAGE_GENERATION=true` bypasses real LLM calls (`openai.image-adapter.ts`; `generate.service.ts:377-479`).
- `finalizeCompleted` is one local DB transaction containing the job claim, assistant/session updates, and outbox row (`finalize.ts:46-116`). The job becomes `captured` before the wallet capture event is necessarily consumed; the frontend polling terminal condition can therefore observe completion before wallet capture propagation finishes.

### 5.3 Generation failure and credit release/compensation

**Initiator:** BullMQ/delivery or enqueue path in generation-worker; wallet compensates through both synchronous HTTP (enqueue failure) and asynchronous event (exhausted retries). **No central Saga coordinator exists.** Failure handling is split across BullMQ retry/backoff, worker finalization, outbox relay and wallet event handlers.

```mermaid
sequenceDiagram
  autonumber
  participant API as generation-worker HTTP API
  participant W as wallet-service
  participant GDB as generation_db
  participant Q as Redis BullMQ
  participant WK as generation-worker BullMQ Worker
  participant RMQ as RabbitMQ

  API->>W: sync HTTP reserve for jobId
  Note over API,W: If API process crashes after reserve and before enqueue, no compensation runs and coins stay reserved.
  alt enqueue throws
    API->>GDB: mark assistant failed and job failed
    API->>W: sync HTTP POST /api/wallet/release
    alt release succeeds
      API->>GDB: update job to released
    else release fails
      Note over API,GDB: job remains failed and reserved coins remain held
    end
  else enqueue succeeds
    Q--)WK: deliver attempt 1
    loop Up to 3 attempts with exponential backoff
      WK-->>Q: rethrow provider, upload or finalization error
    end
    Q--)WK: worker failed event when attemptsMade >= attempts
    WK->>WK: void finalizeJobFailure - invoked without await
    alt assistant message is already completed with an image
      WK->>GDB: transaction compare-and-set job to captured and insert outbox generation.completed
      WK->>RMQ: publish generation.completed
      RMQ--)W: captureCoins idempotent on capture:jobId
    else no delivered image
      WK->>GDB: transaction compare-and-set job to failed and insert outbox generation.failed
      WK->>RMQ: publish generation.failed
      RMQ--)W: releaseCoins idempotent on release:jobId
      Note over W: DB job status remains failed after event-driven release, not released
    end
  end
```

**Verified failure details:**

- Worker retries are BullMQ retries; `processQueuedJob` rethrows errors until attempts are exhausted (`generate.service.ts:505-524`). Nonterminal jobs run; terminal jobs are skipped; a completed assistant row with an image causes reconciliation/capture rather than refund (`generate.service.ts:255-337,547-583`).
- The `failed` event listener checks exhaustion, then calls `void generateService.finalizeJobFailure(...)` without awaiting it (`generation.worker.ts:45-71`). If this finalizer crashes or its DB work fails, the failure is only logged; the job can remain processing with coins reserved. No periodic job/stale-reservation sweeper was found in tracked source.
- `finalizeFailed` writes job `failed`, fails the assistant message if not completed, and inserts `generation.failed` outbox row in one DB transaction (`finalize.ts:127-164`). Relay publishes it (`generate.service.ts:586-603`).
- Wallet release is idempotent on `release:{jobId}`; if a capture already exists it throws `CONFLICT` (`wallet.service.ts:236-318`). Because RabbitMQ consumer drops handler errors, that conflict message is discarded rather than retried.
- On normal failure, wallet release leaves the generation job status as `failed`; only the enqueue-error compensation path attempts status `released`.
- If reserve succeeded but `updateJobStatus(reserved)` throws in the intake try-block, the catch marks job/assistant failed without releasing the reservation (`generate.service.ts:156-168`).

### 5.4 Prompt enhancement workflow

**Initiator:** frontend `POST /api/enhance-prompt` via gateway. **Synchronous dependencies:** quote and reserve HTTP to wallet, and a synchronous OpenAI chat-completion call held open for the HTTP request. **Asynchronous side effect:** direct RabbitMQ terminal event; notification skips these events because kind is `prompt_enhance`, while wallet captures or releases. This path does **not** use outbox and publishes the completed event before writing the job's `captured` status.

```mermaid
sequenceDiagram
  autonumber
  participant FE as Frontend SPA
  participant GW as API Gateway
  participant API as generation-worker HTTP API
  participant W as wallet-service
  participant GDB as generation_db
  participant OAI as OpenAI API
  participant RMQ as RabbitMQ
  participant N as notification-service

  FE->>GW: POST /api/enhance-prompt with JWT and Idempotency-Key
  GW->>API: HTTP proxy /api/enhance-prompt
  API->>W: sync HTTP POST /api/wallet/quote kind=prompt_enhance
  W-->>API: coinCost
  API->>GDB: create GenerationJob kind=prompt_enhance
  API->>W: sync HTTP POST /api/wallet/reserve
  W-->>API: reserved
  API->>GDB: update job reserved then processing
  API->>OAI: chat.completions.create synchronously
  OAI-->>API: enhancedPrompt
  API-)RMQ: publish generation.completed directly with no outbox
  RMQ--)W: wallet.events -> captureCoins
  RMQ--)N: notification.events -> skipped because kind is prompt_enhance
  API->>GDB: mark job captured after publish
  API-->>GW: 200 enhanced prompt result
  GW-->>FE: 200 enhanced prompt result

  alt enhancement, completed publish, or status update throws
    API->>GDB: mark job failed
    API-)RMQ: publish generation.failed directly
    RMQ--)W: wallet.events -> releaseCoins
    alt failed event publish also throws
      API->>W: sync HTTP release fallback
      API->>GDB: mark job released if release succeeds
    end
  end
```

**Verified failure/ordering nuances (`enhance.service.ts:42-140`):**

- Success path publishes `generation.completed` before updating status to `captured` (lines 80-92).
- If publish succeeds but the subsequent DB status update throws, control enters the catch block, marks job `failed`, and attempts to publish `generation.failed`. Wallet can receive both terminal events. Its `capture:{jobId}` / `release:{jobId}` conflict logic makes the first terminal event win; the second handler throws and is dropped by RabbitMQ consumer. The DB may still say `failed` or `released`; the notification service skips both anyway.
- If completed publish fails, catch writes `failed` and attempts failed publish; if that publish also fails, synchronous wallet release is attempted and status becomes `released` on success.
- On OpenAI enhancement failure, `generation.failed` is direct-published; wallet releases; notification skips.

### 5.5 Stripe purchase, crediting and receipt/failure notification

**Initiator:** frontend checkout through gateway and wallet. **Synchronous:** gateway → wallet, wallet → Stripe, and Stripe → wallet inbound webhook directly. **Asynchronous:** wallet direct-publishes purchase events to RabbitMQ for notification. **Completion communication:** frontend polls checkout status through gateway; it does not wait for RabbitMQ email. **Failure characteristics:** wallet DB updates and RabbitMQ publish are not atomic; no outbox; direct publish occurs only for newly credited checkout, so Stripe retries after a credit-with-publish-failure do not republish the event.

```mermaid
sequenceDiagram
  autonumber
  participant FE as Frontend SPA
  participant GW as API Gateway
  participant W as wallet-service
  participant WDB as wallet_db
  participant STRIPE as Stripe
  participant RMQ as RabbitMQ
  participant N as notification-service

  FE->>GW: POST /api/wallet/checkout with packageId
  GW->>W: HTTP proxy
  W->>STRIPE: create customer if missing and create Checkout Session
  STRIPE-->>W: sessionId and checkoutUrl
  W->>WDB: insert CheckoutSession status=pending
  W-->>GW: checkoutUrl and sessionId
  GW-->>FE: checkoutUrl and sessionId
  FE->>STRIPE: user completes hosted checkout

  STRIPE->>W: direct POST /webhooks/stripe signed raw body
  W->>W: verify Stripe signature
  alt checkout.session.completed
    W->>WDB: creditPurchase transaction - unique stripePaymentId and purchase:id
    W->>WDB: mark CheckoutSession completed in separate update
    W-)RMQ: publish wallet.purchase_completed only if newly credited
    RMQ--)N: notification.events -> purchase receipt email
  else checkout.session.expired or async_payment_failed
    W->>WDB: updateMany pending to expired or failed
    W-)RMQ: publish wallet.purchase_failed
    RMQ--)N: notification.events -> purchase failure email
  end

  loop Frontend polls payment status
    FE->>GW: GET /api/wallet/payments/:sessionId
    GW->>W: HTTP proxy
    W->>WDB: read CheckoutSession
    W-->>FE: payment status
  end
```

**Verified failure details:**

- Checkout start: `checkout.service.ts:36-87` creates Stripe customer/session and pending `CheckoutSession`; Stripe webhook route is deliberately not proxied through the gateway (`routes/wallet.ts:188-190`; `routes/webhook.ts:26-63`).
- Signature verification: `webhook.service.ts:23-31`; invalid signature produces 400.
- Completed webhook: `creditPurchase` transaction first (`wallet.service.ts:352-401`), then separate `markCheckoutCompleted` update (`webhook.service.ts:98-114,135-142`), then direct publish only when `credited === true` (`webhook.service.ts:144-166`). If credit commits but publish fails and Stripe retries, `creditPurchase` returns `credited:false`, handler marks completed and returns without republishing. Receipt event is permanently lost absent manual another trigger.
- If credit succeeds but `markCheckoutCompleted` fails, Stripe retry finds existing transaction and takes the `credited:false` path, again skipping publish.
- Failed/expired webhook: `updateMany` only matches `status: "pending"`; if a retry finds zero rows, it returns without republishing. Publish failure after status update is equally unrecoverable (`webhook.service.ts:190-223`).
- Frontend payment status read: `checkout.service.ts:89-113`; frontend API: `api-client.ts:241-246`.

### 5.6 Notification delivery

- **Initiator:** external events in RabbitMQ. **Consumers:** `notification-service` only. **Mechanism:** nodemailer SMTP.
- **Event mapping:** OTP, welcome, purchase completed, purchase failed, generation completed/failed.
- **Success/failure semantics:** handler returns only after SMTP send completes; then RabbitMQ ack. SMTP failure throws, causing `nack(false,false)` and message drop with no retry/DLQ. No event deduplication exists, so duplicate publishes create duplicate emails. Service performs `mail.verify()` at startup; SMTP misconfiguration prevents consumer startup (`notification-service/src/index.ts:18-29`).
- **Synchronous dependencies:** the consumer's ack is tied to synchronous SMTP completion; no outbox or local notification persistence exists.

---

## 6. Distributed Transaction Handling

### What consistency mechanisms actually exist?

There is **no two-phase commit, distributed transaction, XA, or cross-database transaction**. Each service commits only to its own database:

- `generation-worker` owns `generation_db`, including messages/jobs/outbox.
- `wallet-service` owns `wallet_db`, including balances/reserved coins/transactions/checkout sessions.
- `auth-service` owns `auth_db`.

Cross-service state is coordinated through synchronous HTTP and asynchronous RabbitMQ events, local idempotency keys, compare-and-set status transitions, and a partial outbox. All are application-level coordination.

### Reservation and generation lifecycle

| Stage | Mechanism | Synchronous or async | Failure behavior / gap |
|---|---|---|---|
| Quote | `generation-worker` → wallet `POST /api/wallet/quote` | Sync HTTP | Fixed configured cost returned; no DB write. Request fails if wallet unavailable. |
| Create job/messages | `generation-worker` local Prisma writes user message, assistant message (`queued`), `GenerationJob(created)` | Local DB | Happens before reserve. If reserve fails, catch marks assistant and job `failed`; no wallet transaction exists. |
| Reserve coins | `wallet.reserveCoins` via sync HTTP | Sync HTTP | Prisma transaction upserts wallet, checks `balanceCoins >= amount`, decrements `balanceCoins`, increments `reservedCoins`, creates transaction `reserve:{jobId}`. Idempotent on replay. |
| Update job to reserved/processing and enqueue | Worker updates `generation_db`, adds BullMQ job with `jobId` | Local DB + Redis | If enqueue throws: mark failed, sync release, attempt job `released`. If wallet release fails: coins stay reserved. If update/status or worker process fails after reserve: coins can stay reserved with no release. |
| Background processing | BullMQ Worker `processQueuedJob` attempts up to 3 with exponential backoff | Redis/BullMQ async | Retryable errors rethrow; nonterminal job stays in processing until retry. |
| Success finalization | `finalizeCompleted`: one DB tx CAS job -> `captured`, assistant `completed`, session pointers, outbox row `generation.completed` | Local DB tx; relay async RabbitMQ | CAS ensures concurrent finalizers produce one winner. Outbox write is atomic with local status. Relay is best-effort and retried on interval. |
| Wallet capture | Wallet consumes `generation.completed`; `captureCoins` creates `capture:{jobId}` and decrements `reservedCoins` | Async RabbitMQ | Idempotent on duplicate capture. If event is lost/dropped, reserved coins stay held and job stays captured with no automatic reconciliation. |
| Failure finalization | On exhausted attempts, `finalizeJobFailure`: if assistant already completed with image -> capture; otherwise DB tx CAS job -> `failed` + outbox `generation.failed` | Local DB tx + async RabbitMQ | Called unawaited from BullMQ `failed` event; finalizer failure/crash leaves job nonterminal and coins reserved. No general stale-job/reservation sweeper found. |
| Wallet release | Wallet consumes `generation.failed`; `releaseCoins` increments `balanceCoins`, decrements `reservedCoins`, creates `release:{jobId}` | Async RabbitMQ | Idempotent on duplicate. Job status stays `failed`; worker does not update it to `released` after event-driven release. Handler errors are nacked without requeue and dropped. |
| Synchronous compensation | `/api/wallet/release` HTTP exists and is used by worker when enqueue fails and by prompt enhance when failed-event publish also fails | Sync HTTP | Not used for normal asynchronous generation-terminal failures. If sync release fails, no further compensation is attempted beyond logging. |

### Is there a central coordinator or Saga?

- **No formal Saga implementation exists.** There is no saga state machine, saga log, process manager, compensation command log, or durable workflow orchestrator.
- `generation-worker` acts as a **de facto orchestration point for intake** (model/session setup, quote, reserve, job creation, enqueue, finalization) and performs synchronous compensation when enqueue fails.
- Settlement after terminal generation is **implicit choreography**: generation-worker emits a terminal integration event; wallet and notification independently react via their own queues. Wallet capture/release handlers do not invoke generation-worker or confirm compensation.
- It is therefore best described as **partial orchestration for intake + event-choreographed settlement**, a **partial/implicit saga-like workflow**, not a genuine choreography-based or orchestration-based Saga pattern.
- The same applies to signup/purchase notifications: events trigger independent local handlers with no tracked cross-service process state.

### Distributed consistency gaps verified in current code

1. **Reserve is synchronous and committed before enqueue.** API crash after reserve before enqueue, or failure after wallet reserve before job status update, can strand reserved coins.
2. **Failure finalizer is fire-and-forget.** `void finalizeJobFailure(...)` is not awaited; failure is only logged (`generation.worker.ts:62-70`). No recovery sweeper was found.
3. **Outbox covers only normal generation terminal events.** Auth events, prompt enhance, and purchase events are non-atomic direct publishes.
4. **Outbox relay is not broker-confirmed or row-claimed.** Duplicate publishes and false `publishedAt` on connection loss are possible.
5. **RabbitMQ consumer drops failed handlers.** Wallet release/capture failure or SMTP failure becomes permanent loss with no dead-letter/replay path.
6. **Notification has no idempotency.** Duplicate generation terminal publishes, outbox races, or broker redelivery can duplicate emails.
7. **Prompt enhance can emit both terminal events** if DB status update fails after completed publish; wallet conflict logic prevents double settlement but DB/event state can diverge (job may be marked failed while coins were captured).
8. **Purchase receipt/failure events can be permanently lost on Stripe retry** because publishing is tied to the one-time `credited` or `pending -> failed/expired` transition, with no outbox.

---

## 7. Architectural Patterns

| Pattern | Status | Evidence | Why it qualifies or does not |
|---|---|---|---|
| **Synchronous Request-Response** | **Implemented** | Frontend axios → gateway; gateway `fetch` proxy; worker `WalletClient` quote/reserve/release; health checks | Network request/response with explicit return values and status handling. No sync RPC over RabbitMQ. |
| **Asynchronous Messaging** | **Implemented** | RabbitMQ publish/consume infrastructure, topic exchange and durable queues; BullMQ/Redis queue `image-generation` | Two distinct async mechanisms: integration events (RabbitMQ) and background job execution (BullMQ). |
| **Hybrid Sync/Async Communication** | **Implemented** | Generation HTTP path reserves synchronously then enqueues; terminal completion fans out asynchronously; purchases sync with Stripe and async with notification | Sync and async coexist inside the same business workflows. |
| **API Gateway / BFF** | **Implemented, thin** | `api-gateway` proxies all frontend routes, validates JWT, injects `X-User-*`, forwards multipart, aggregates health for three services | It is a real edge/BFF with JWT enforcement and header/context propagation. It contains minimal business logic. It does **not** implement rate limiting, retries, circuit breaking, request timeouts, or service discovery. RabbitMQ config/dependencies in gateway are unused. |
| **Database-per-Service** | **Implemented logically, not physically isolated** | Separate Prisma schemas/DB URLs for auth, wallet, worker; no cross-service DB queries found; init SQL creates distinct DBs on one local Postgres instance | Qualifies as logical per-service data ownership and no direct cross-service DB access. Caveat: all use one shared Postgres server in local Compose. `notification-service` requires `DATABASE_URL` but uses no database. |
| **Event-Driven Architecture** | **Partially implemented** | RabbitMQ events drive welcome bonus, wallet capture/release, and all emails; generation outbox drives settlement | Side effects are event-driven, but the primary request path, billing reservation, authorization, and job execution are synchronous HTTP/BullMQ; events are integration events for downstream reactions, not the sole system backbone. No event sourcing or event-driven reads. |
| **Transactional Outbox** | **Partially implemented** | `finalizeCompleted` / `finalizeFailed` write `generation_outbox` in same tx as job state; relay retries every 5 s; unique `job_id` | Correctly applied to normal image-generation terminal events only. Not applied to auth events, wallet webhook purchase events, or prompt-enhance events. Relay lacks confirms/locking and can duplicate or falsely mark published. |
| **Choreography-based Saga** | **Not implemented as a complete Saga; limited implicit choreography exists** | Wallet and notification independently consume generation events; wallet has idempotent capture/release handlers; no saga state/process log | There is event-driven settlement, but no end-to-end saga definition, no durable multi-step state, no comprehensive compensation protocol for every step, and notification does not participate in compensation. Describing it as a full Choreography Saga would overstate the code. |
| **Orchestration-based Saga** | **Not implemented** | `generation-worker` coordinates intake via sync HTTP and finalizes jobs, with sync release fallback | The worker has workflow-owner behavior but lacks a durable orchestrator/state machine and dedicated compensating transactions across all participating services. This is orchestration-like intake, not an implemented Saga pattern. |
| **CQRS** | **Not found** | No separate command/query models, projections, or read-store replicas. Frontend and services read the same write tables (`generation_jobs`, `generation_messages`, `wallet`, `checkout_sessions`). | Event handlers update local side effects, not query projections. Polling endpoints read primary tables directly. |
| **Domain Events vs Integration Events** | **Integration events implemented; domain-event layer/event sourcing not found** | `PlatformEvent` envelope + RabbitMQ routing keys; events carry integration-oriented payloads including email/name and image URLs | Messages are integration events propagated between services for side effects. There is no aggregate event store, domain-event persistence stream, or separate domain-event dispatch layer. `generation.completed/failed` are domain-fact-derived integration events, not an event-sourced domain model. |

### Key distinction: RabbitMQ events are not automatically a Saga

The RabbitMQ flows here are **one-to-many side-effect notifications**:

- `user.registered` triggers a wallet bonus and a welcome email.
- `generation.completed/failed` triggers wallet settlement and optionally an email.
- `wallet.purchase_*` triggers an email.

Wallet and notification consume independent copies and do not coordinate a multi-step process with the publisher. The only compensation-like logic is wallet capture/release in response to generation terminal events and synchronous `/api/wallet/release` fallback calls from the worker.

---

## 8. Architecture Assessment

### Strengths

- **Clear service ownership and logical DB separation.** Each stateful service owns its schema/database; no evidence of cross-service database access.
- **Wallet ledger semantics and idempotency are the strongest part of the system.** Reserve/capture/release operate in Prisma transactions with unique idempotency keys; capture/release conflict checks protect against double settlement; purchase crediting uses unique `stripePaymentId` and `purchase:{stripePaymentId}` (`wallet.service.ts:53-401`).
- **CAS terminal state in generation finalization.** `finalizeCompleted` and `finalizeFailed` update only nonterminal jobs, preventing concurrent finalizers from both winning (`finalize.ts:15-21,66-71,136-141`).
- **Correct outbox transaction in core generation path.** Job terminal state, assistant/session updates, and outbox event insert commit atomically; unique `jobId` prevents duplicate outbox rows; retries preserve event ID (`finalize.ts`, `outbox.ts`).
- **Asynchronous side effects decouple notifications and wallet settlement** from the interactive generation request, while correlation IDs and structured logging are propagated through HTTP, wallet client, and events.
- **Manual RabbitMQ ack after handler completion** and durable queues/messages are appropriate basics; Stripe webhook signature verification uses raw body correctly.
- **API Gateway is thin.** It handles edge auth/proxy concerns rather than accumulating business logic.

### Prioritized risks and weaknesses

| Severity | Finding | Evidence and impact |
|---|---|---|
| **High** | **DB writes and RabbitMQ publishes are non-atomic for auth, wallet purchases, and prompt enhance** | Auth commits user/OTP or verification before direct publish (`signup.controller.ts:33-50`; `verify-otp.controller.ts:48-62`). Lost OTP event means no email; lost `user.registered` means no bonus/welcome. Purchase credit commits then publishes only when `credited` (`webhook.service.ts:135-166`); Stripe retry loses event. Enhance publishes directly around DB status updates (`enhance.service.ts:80-135`). |
| **High** | **RabbitMQ consumer treats handler failure as permanent drop** | `nack(message, false, false)` with no DLX/retry (`rabbitmq-client/src/index.ts:58-60`). Wallet capture/release errors, conflict errors, malformed JSON, and SMTP failures are discarded. Notification emails silently lost; wallet reservation can stay held forever. |
| **High** | **No publish confirms; outbox relay marks rows published without broker confirmation and does not lock rows** | Regular channel `createChannel` (`rabbitmq-client/src/index.ts:16`); `publish` ignores confirmation; `relayOutbox` finds pending rows, publishes, then stamps `publishedAt` (`outbox.ts:30-61`). Concurrent immediate/scheduled relays or multiple worker instances can duplicate-publish; broker loss after write can lose event while row is considered published. |
| **High** | **Generation reservation can be stranded with no reconciling sweeper** | Sync reserve precedes enqueue (`generate.service.ts:115-184`); crash or status-update failure after reserve has no compensation; enqueue release failure leaves coins reserved; failed-job finalizer is unawaited (`generation.worker.ts:62-70`). No stale-job/reservation recovery job was found in tracked source. |
| **High** | **Payment notification events are unrecoverable after a failed publish or partial webhook update** | `creditPurchase` and `markCheckoutCompleted` and publish are separate operations; retries hit `credited:false` and return before publishing. Expired/failed path only publishes when pending update count > 0 (`webhook.service.ts:173-227`). |
| **High** | **Downstream authentication trusts spoofable `X-User-*` headers** | Wallet and worker never verify JWT (`wallet-service/src/plugins/auth.ts`; `generation-worker/src/plugins/auth.ts:9-33`); auth-service also prefers headers (`auth-service/src/plugins/auth.ts:28-38`). Direct network exposure or gateway bypass permits impersonation. Shared static `JWT_SECRET` between gateway/auth-service adds coupling. |
| **Medium-High** | **Prompt enhancement can produce inconsistent terminal events/state** | Publishes `generation.completed` before updating DB to `captured`; later DB failure enters catch and can publish `generation.failed`. Wallet first-wins conflict prevents refund after capture, but job DB may report `failed` while coins were captured; no outbox. |
| **Medium-High** | **Notification is at-most-once on failure and at-least-once on delivery with no dedupe or persistence** | SMTP throws cause drop; duplicate Rabbit delivery/duplicate publish causes duplicate email; `DATABASE_URL` configured but unused; no notification log. |
| **Medium** | **Synchronous coupling and limited resilience in request path** | Worker request path synchronously calls wallet quote and reserve; wallet outage blocks generation/enhance intake. Gateway `/api/gateway` fetch calls have no timeout, retry, circuit breaker, or rate limiting (`http-client.ts:34-52`); frontend axios timeout is 120 s; `/health` always returns aggregate status "ok" even if downstream checks are "unavailable" and omits notification (`routes/health.ts:9-25`). |
| **Medium** | **Deployment and operational model is incomplete in repository** | Compose runs only infra; app service blocks commented out (`docker-compose.yml:49-62`); only generic `infra/docker/Dockerfile.template`; `infra/k8s` only `.gitkeep`; localhost env URLs. Production topology, service discovery, replication, and gateway exposure are unverified/not present. |
| **Medium** | **Shared infrastructure and external providers are single points of failure** | Single local Postgres, RabbitMQ, Redis, SMTP/MailHog, plus external S3/Stripe/OpenAI/Gemini; worker/API/relay share one process, coupling scaling and restarts. Services also depend on DB/RabbitMQ availability at startup. |
| **Medium** | **Stale/dead integration surfaces create drift risk** | Gateway proxies `/api/history*` to worker with no worker route (`routes/history.ts`; `app.ts:60-87`). `generation.requested` is declared/bound but unused. Gateway carries RabbitMQ config/package dependencies without using RabbitMQ. |
| **Low-Medium** | **Outbox retention/operations incomplete** | No pruning of published outbox rows; warnings after 20 failed publish attempts only; no DLQ/replay tooling. |

### Improvement opportunities, prioritized

1. **Complete transactional event publication.** Add outbox writes inside the same DB transaction for auth OTP/registered events, wallet purchase credited/failed events, and prompt-enhance events. Publish all events through an outbox relay.
2. **Make outbox relay safe and broker-confirmed.** Claim batches atomically (locking/lease or `SKIP LOCKED`-style pattern), use publisher confirms, and mark `publishedAt` only after broker ack. Add deduplication/inbox keys per consumer and retention policy for published rows.
3. **Add RabbitMQ delivery resilience.** Configure retry/backoff queues and a dead-letter exchange/queue; set consumer prefetch; requeue/retry transient handler failures up to a limit; add operational replay. Add notification idempotency so duplicate events do not resend email.
4. **Add generation recovery semantics.** Ensure exhausted-retry finalization is reliably awaited/processed, and add reconciliation for stale nonterminal jobs and reservation-vs-job mismatches. Track or sweep reserved coins with no active job/terminal event.
5. **Repair prompt-enhance consistency.** Use a single terminal state transition and outbox event path rather than publishing before DB update; avoid emitting both completed and failed events for one job.
6. **Decouple payment webhook event emission from one-time credit flags.** Record webhook processing state and intended notification event atomically; publish from outbox so Stripe retries or failure between credit and publish do not lose receipts.
7. **Harden service-to-service authentication.** Verify JWTs or use service credentials/mTLS instead of trusting `X-User-*` headers from arbitrary network callers; isolate internal service ports/network; manage and rotate JWT secrets instead of relying on static shared config.
8. **Strengthen gateway/operational resilience.** Add upstream timeouts, bounded retries only where safe/idempotent, circuit breaking/rate limiting, include notification-service in health/readiness, remove dead proxy/RabbitMQ references, and provide actual deployment manifests with health checks and observability/tracing.
9. **Design deployment for shared-infra failure.** Plan PostgreSQL/RabbitMQ/Redis availability, worker/API scaling separation, and external provider/SMTP failure handling once moving beyond local development.

---

## 9. Final Classification

### Interview-ready technical description

> ThumbCraft is an **early-stage distributed microservices system using a hybrid synchronous/asynchronous architecture**. It has a thin **API Gateway/BFF** that verifies JWTs and proxies HTTP requests to independently deployable **auth-service**, **wallet-service**, and **generation-worker**, plus a **notification-service** that is RabbitMQ-driven. Services use **logical database-per-service** with separate PostgreSQL databases on a shared local server, and there is no cross-service database access. Interactive request-response and billing intake are mostly **synchronous HTTP**, including worker-to-wallet quote/reserve/release calls. Cross-service side effects use **RabbitMQ integration events** on a single durable topic exchange (`platform.events`) to trigger wallet welcome bonuses, coin capture/release, and email notifications. Real image-generation work is handled by an **internal BullMQ/Redis worker queue**, not RabbitMQ. The system implements a **partial transactional outbox only for normal image-generation terminal events** and uses wallet idempotency keys to make capture/release safe under duplicate delivery. It does **not** implement CQRS, event sourcing, a complete Saga, or outbox across all event producers; settlement is a partial orchestration/event-choreography hybrid rather than a formal Saga. Operationally it is prototype/early-stage: local Compose provisions only infrastructure, app containers/manifests are not wired, and several reliability gaps remain—direct non-atomic publishes, consumer drops without DLQ/retry, unconfirmed outbox publishing, and stuck-reservation recovery gaps.

### Short classification

| Dimension | Verdict |
|---|---|
| **System style** | Hybrid distributed microservices: thin API Gateway/BFF + synchronous HTTP request-response + selective RabbitMQ event-driven integration |
| **Service boundaries** | Modular service-owned domains, each in a separate deployable Node/Fastify process with its own Prisma schema |
| **Data architecture** | Logical database-per-service (`auth_db`, `wallet_db`, `generation_db`) on one shared local PostgreSQL server; `notification_db` unused |
| **Synchronous composition** | Gateway → services over HTTP; `generation-worker` → `wallet-service` quote/reserve/release over sync HTTP |
| **Asynchronous composition** | RabbitMQ topic exchange `platform.events` for integration events; Redis/BullMQ `image-generation` queue for background generation jobs |
| **Event-driven maturity** | Partial: downstream side effects and settlement are event-driven, but request intake, authorization, billing reservation, and execution are not |
| **Transactional consistency** | No distributed transactions. Idempotency keys + compare-and-set + a partial outbox + implicit compensation; no formal Saga |
| **Outbox coverage** | Only normal `kind = "generation"` terminal events; absent in auth, prompt-enhance, and Stripe purchase paths |
| **RabbitMQ reliability posture** | Durable resources and manual ack after success, but no publisher confirms, no retry/DLX/DLQ, no consumer dedupe, no prefetch control |
| **Gateway maturity** | Edge JWT auth, header/correlation propagation, and proxy — no rate limiting, timeouts, retries, circuit breakers, or service discovery |
| **Operational maturity** | Early-stage/prototype. Compose provisions infrastructure only; app containers/manifests are not wired; production topology is unverified |
| **Overall classification** | **Early-stage hybrid distributed microservices system with selective event-driven integration and partial transactional-outbox/compensation mechanics — operationally immature relative to a production event-driven or Saga-based architecture.** |

### Audit conclusion

The source supports classifying ThumbCraft as a genuine multi-process distributed system rather than a modular monolith, and as a hybrid sync/async architecture rather than a fully event-driven one. Its strongest design elements are the thin gateway, logical service-owned databases, transactionally sound wallet ledger operations with idempotency, compare-and-set job terminal transitions, the correctly scoped generation outbox, and Stripe webhook signature verification.

Its most consequential architectural gaps are the direct non-transactional event publishes outside the generation outbox, RabbitMQ consumers that drop failed messages without retry or dead-lettering, unconfirmed and unlocked outbox relay publishing, unrecovered stranded wallet reservations, spoofable trusted `X-User-*` headers if services are directly reachable, and the absence of formal Saga coordination, CQRS, event sourcing, and production deployment/service-discovery configuration in the repository.

**This audit document is based on read-only static inspection of source at commit `3c63b44`; no application source or configuration files were modified.**
