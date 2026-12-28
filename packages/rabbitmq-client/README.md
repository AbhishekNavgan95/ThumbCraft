# `@platform/rabbitmq-client`

[← Packages](../README.md) · [Root](../../README.md)

Thin `amqplib` wrapper used by auth, wallet, generation, notification, and gateway.

- `connect()` — asserts `platform.events` (topic) and `platform.dlx` (direct), sets consumer **prefetch** (default 10)
- `publish(routingKey, event)` — persistent JSON on a **confirm channel** (publish fails if the broker does not ack)
- `consume(queue, handler, routingKeys)` — declares the queue with **dead-letter** args, binds a matching `*.dlq` queue to `platform.dlx`, **acks** on success, **nacks without requeue** on failure (message lands in `queue.dlq` for replay)

After upgrading topology, recreate local queues once: `RABBITMQ_RECREATE_QUEUES=true pnpm infra:bootstrap`.

Do not treat the broker as source of truth for chat or balances; wallet ledger idempotency still matters for duplicate deliveries.

Depends on [`@platform/messaging-contract`](../messaging-contract/README.md).

```bash
pnpm --filter @platform/rabbitmq-client build
```
