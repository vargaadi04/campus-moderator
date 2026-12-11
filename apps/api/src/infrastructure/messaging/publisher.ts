import { randomUUID } from 'node:crypto';
import type { ConfirmChannel, Message } from 'amqplib';

export function confirmedPublisher(
  channel: ConfirmChannel,
  timeoutMs: number,
  onTimeout: () => void,
) {
  const pending = new Map<string, (error?: Error) => void>();
  channel.on('return', (message: Message) => {
    pending.get(message.properties.messageId)?.(new Error('Message was unroutable'));
  });
  channel.once('close', () => {
    for (const finish of pending.values()) finish(new Error('Publisher channel closed'));
  });

  return (exchange: string, key: string, body: Buffer, retries = 0) =>
    new Promise<void>((resolve, reject) => {
      // Identify each publish call so a returned copy cannot be matched to another in-flight copy.
      const messageId = randomUUID();
      const finish = (error?: Error) => {
        clearTimeout(timeout);
        pending.delete(messageId);
        if (error) reject(error);
        else resolve();
      };
      const timeout = setTimeout(() => {
        finish(new Error('Publisher confirm timed out'));
        onTimeout();
      }, timeoutMs);
      pending.set(messageId, finish);
      try {
        channel.publish(
          exchange,
          key,
          body,
          {
            mandatory: true,
            persistent: true,
            contentType: 'application/json',
            messageId,
            headers: { 'campus-retries': retries },
          },
          (error: Error | null) => finish(error ?? undefined),
        );
      } catch (error) {
        finish(error instanceof Error ? error : new Error('Publish failed'));
      }
    });
}
