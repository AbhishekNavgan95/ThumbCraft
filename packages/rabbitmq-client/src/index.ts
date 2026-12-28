import amqplib from "amqplib";
import {
  PLATFORM_DLX,
  PLATFORM_EXCHANGE,
  consumerQueueOptions,
  deadLetterQueueName,
  type PlatformEvent,
  type RoutingKey,
} from "@platform/messaging-contract";

export interface RabbitMQClientOptions {
  url: string;
  /** Max unacked deliveries per consumer channel (default 10). */
  prefetch?: number;
}

export class RabbitMQClient {
  private connection: amqplib.ChannelModel | null = null;
  private channel: amqplib.ConfirmChannel | null = null;

  constructor(private readonly options: RabbitMQClientOptions) {}

  async connect(): Promise<void> {
    this.connection = await amqplib.connect(this.options.url);
    this.channel = await this.connection.createConfirmChannel();
    await this.channel.assertExchange(PLATFORM_EXCHANGE, "topic", { durable: true });
    await this.channel.assertExchange(PLATFORM_DLX, "direct", { durable: true });
    const prefetch = this.options.prefetch ?? 10;
    await this.channel.prefetch(prefetch);
  }

  /**
   * Declare a consumer queue, its DLQ, and DLX binding. Idempotent when queue args match.
   */
  private async assertConsumerQueueWithDlq(queue: string): Promise<void> {
    if (!this.channel) {
      throw new Error("RabbitMQ client is not connected");
    }

    const dlq = deadLetterQueueName(queue);
    await this.channel.assertQueue(dlq, { durable: true });
    await this.channel.bindQueue(dlq, PLATFORM_DLX, dlq);
    await this.channel.assertQueue(queue, consumerQueueOptions(queue));
  }

  async publish<TPayload>(routingKey: RoutingKey, event: PlatformEvent<TPayload>): Promise<void> {
    if (!this.channel) {
      throw new Error("RabbitMQ client is not connected");
    }

    const body = Buffer.from(JSON.stringify(event));
    await new Promise<void>((resolve, reject) => {
      this.channel!.publish(PLATFORM_EXCHANGE, routingKey, body, {
        contentType: "application/json",
        persistent: true,
        messageId: event.eventId,
        correlationId: event.correlationId,
      }, (err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  async consume<TPayload>(
    queue: string,
    handler: (event: PlatformEvent<TPayload>, routingKey: string) => Promise<void>,
    routingKeys: string[] = [],
  ): Promise<void> {
    if (!this.channel) {
      throw new Error("RabbitMQ client is not connected");
    }

    await this.assertConsumerQueueWithDlq(queue);
    for (const routingKey of routingKeys) {
      await this.channel.bindQueue(queue, PLATFORM_EXCHANGE, routingKey);
    }

    await this.channel.consume(queue, (message) => {
      if (!message || !this.channel) {
        return;
      }

      void (async () => {
        try {
          const event = JSON.parse(message.content.toString()) as PlatformEvent<TPayload>;
          await handler(event, message.fields.routingKey);
          this.channel?.ack(message);
        } catch {
          // requeue=false routes to DLQ when the queue declares x-dead-letter-exchange
          this.channel?.nack(message, false, false);
        }
      })();
    });
  }

  async close(): Promise<void> {
    await this.channel?.close();
    await this.connection?.close();
    this.channel = null;
    this.connection = null;
  }
}

export { PLATFORM_EXCHANGE, PLATFORM_DLX, deadLetterQueueName, consumerQueueOptions };