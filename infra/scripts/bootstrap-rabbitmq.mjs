#!/usr/bin/env node
/**
 * Bootstrap RabbitMQ topology for local development.
 * Run after RabbitMQ is up: node infra/scripts/bootstrap-rabbitmq.mjs
 *
 * Creates:
 *  - exchange: platform.events (topic)
 *  - exchange: platform.dlx (direct, dead-letter routing)
 *  - consumer queues with x-dead-letter-exchange + matching *.dlq queues
 *  - bindings per plan.md
 *
 * If queues were created before DLQ args were added, set RABBITMQ_RECREATE_QUEUES=true
 * once to delete and recreate consumer queues (dev only).
 */

const RABBITMQ_URL = process.env.RABBITMQ_URL ?? "amqp://guest:guest@localhost:5672";
const EXCHANGE = "platform.events";
const DLX = "platform.dlx";
const RECREATE = process.env.RABBITMQ_RECREATE_QUEUES === "true";

function dlqName(queue) {
  return `${queue}.dlq`;
}

function consumerQueueOptions(queue) {
  const dlq = dlqName(queue);
  return {
    durable: true,
    arguments: {
      "x-dead-letter-exchange": DLX,
      "x-dead-letter-routing-key": dlq,
    },
  };
}

const bindings = [
  { queue: "wallet.events", keys: ["user.registered", "generation.completed", "generation.failed"] },
  { queue: "generation.worker", keys: ["generation.requested"] },
  {
    queue: "notification.events",
    keys: [
      "auth.otp_requested",
      "user.registered",
      "generation.completed",
      "generation.failed",
      "wallet.purchase_completed",
      "wallet.purchase_failed",
    ],
  },
];

async function main() {
  const amqplib = await import("amqplib");
  const connection = await amqplib.connect(RABBITMQ_URL);
  const channel = await connection.createChannel();

  await channel.assertExchange(EXCHANGE, "topic", { durable: true });
  await channel.assertExchange(DLX, "direct", { durable: true });

  for (const { queue, keys } of bindings) {
    const dlq = dlqName(queue);

    if (RECREATE) {
      await channel.deleteQueue(queue).catch(() => {});
      await channel.deleteQueue(dlq).catch(() => {});
      console.log(`recreated (deleted) ${queue} and ${dlq}`);
    }

    await channel.assertQueue(dlq, { durable: true });
    await channel.bindQueue(dlq, DLX, dlq);
    await channel.assertQueue(queue, consumerQueueOptions(queue));

    for (const key of keys) {
      await channel.bindQueue(queue, EXCHANGE, key);
      console.log(`bound ${queue} <- ${key}`);
    }
    console.log(`dlq ready: ${dlq} (bound to ${DLX} routing key ${dlq})`);
  }

  await channel.close();
  await connection.close();
  if (RECREATE) {
    console.log("RabbitMQ topology ready (queues recreated with DLQ args)");
  } else {
    console.log("RabbitMQ topology ready");
  }
}

main().catch((err) => {
  console.error(err);
  if (String(err?.message ?? err).includes("PRECONDITION_FAILED")) {
    console.error(
      "\nHint: existing queues lack DLQ arguments. For local dev run:\n" +
        "  RABBITMQ_RECREATE_QUEUES=true node infra/scripts/bootstrap-rabbitmq.mjs",
    );
  }
  process.exit(1);
});