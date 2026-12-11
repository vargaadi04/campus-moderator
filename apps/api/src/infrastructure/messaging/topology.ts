import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Channel } from 'amqplib';
import { z } from 'zod';
import { contractsDirectory } from '../../shared/paths.js';

const topologySchema = z.strictObject({
  exchange: z.string().min(1),
  retryExchange: z.string().min(1),
  deadExchange: z.string().min(1),
  retryDelaysMs: z.array(z.number().int().positive()).length(3),
  deliveryLimit: z.number().int().positive(),
  routes: z.strictObject({ request: z.literal('request'), result: z.literal('result') }),
});

export const topology = topologySchema.parse(
  JSON.parse(readFileSync(join(contractsDirectory, 'topology.v1.json'), 'utf8')),
);
export type Route = keyof typeof topology.routes;

export const queueName = (route: Route) => `campus.moderation.${route}.v1`;
export const deadQueueName = (route: Route) => `campus.moderation.${route}.dead.v1`;
export const retryKey = (route: Route, retry: number) => `${route}.${retry}`;

export async function assertTopology(channel: Channel) {
  const { exchange, retryExchange, deadExchange, retryDelaysMs, deliveryLimit, routes } = topology;
  for (const name of [exchange, retryExchange, deadExchange]) {
    await channel.assertExchange(name, 'direct', { durable: true });
  }
  for (const route of Object.values(routes)) {
    const quorum = { 'x-queue-type': 'quorum' };
    const forwarding = {
      ...quorum,
      'x-overflow': 'reject-publish',
      'x-dead-letter-strategy': 'at-least-once',
      'x-dead-letter-routing-key': route,
    };
    await channel.assertQueue(deadQueueName(route), { durable: true, arguments: quorum });
    await channel.bindQueue(deadQueueName(route), deadExchange, route);
    await channel.assertQueue(queueName(route), {
      durable: true,
      arguments: {
        ...forwarding,
        'x-delivery-limit': deliveryLimit,
        'x-dead-letter-exchange': deadExchange,
      },
    });
    await channel.bindQueue(queueName(route), exchange, route);

    for (const [index, delay] of retryDelaysMs.entries()) {
      const key = retryKey(route, index + 1);
      const queue = `campus.moderation.${route}.retry.${index + 1}.v1`;
      await channel.assertQueue(queue, {
        durable: true,
        arguments: { ...forwarding, 'x-message-ttl': delay, 'x-dead-letter-exchange': exchange },
      });
      await channel.bindQueue(queue, retryExchange, key);
    }
  }
}
