import { setTimeout as sleep } from 'node:timers/promises';
import { connect } from 'amqplib';
import type { Channel, ChannelModel } from 'amqplib';
import type { Config } from '../../config/config.js';
import type { Event, EventLogger } from './contracts.js';
import { confirmedPublisher } from './publisher.js';
import type { ResultDelivery } from './result-handler.js';
import { assertTopology, queueName, retryKey, topology } from './topology.js';

export interface RequestPublisher {
  readonly ready: boolean;
  publishRequest(event: Event<'ModerationRequested'>): Promise<void>;
}

export class Broker implements RequestPublisher {
  private publish: ReturnType<typeof confirmedPublisher> | undefined;
  private disconnect: (() => void) | undefined;
  private readonly stopping = new AbortController();
  private task: Promise<void> | undefined;

  constructor(
    private readonly config: Config,
    private readonly handleResult: (delivery: ResultDelivery) => Promise<void>,
    private readonly logger: EventLogger,
  ) {}

  get ready() {
    return this.publish !== undefined;
  }

  start() {
    this.task ??= this.run();
  }

  async stop() {
    this.stopping.abort();
    this.disconnect?.();
    await this.task;
  }

  async publishRequest(event: Event<'ModerationRequested'>) {
    if (!this.publish) throw new Error('Broker is unavailable');
    await this.publish(
      topology.exchange,
      topology.routes.request,
      Buffer.from(JSON.stringify(event)),
    );
  }

  private async run() {
    let delay = 1000;
    while (!this.stopping.signal.aborted) {
      try {
        await this.session(() => {
          delay = 1000;
        });
      } catch {
        if (!this.stopping.signal.aborted)
          this.logger.warn({ code: 'AMQP_UNAVAILABLE' }, 'broker_disconnected');
      }
      if (this.stopping.signal.aborted) break;
      try {
        await sleep(delay, undefined, { signal: this.stopping.signal });
      } catch (error) {
        if (!this.stopping.signal.aborted) throw error;
      }
      delay = Math.min(delay * 2, 15_000);
    }
  }

  private async session(onReady: () => void) {
    const url = new URL(this.config.AMQP_URL);
    if (!url.searchParams.has('heartbeat')) url.searchParams.set('heartbeat', '10');
    const connection = await connect(url.toString(), {
      timeout: this.config.AMQP_CONNECT_MS,
      keepAlive: true,
    });
    const disconnect = Promise.withResolvers<void>();
    let closed = false;
    const stopSession = () => {
      closed = true;
      this.publish = undefined;
      disconnect.resolve();
    };
    this.disconnect = stopSession;
    this.watch(connection, stopSession);
    let consumer: Channel | undefined;
    let consumerTag: string | undefined;
    let accept = true;
    const inflight = new Set<Promise<void>>();
    try {
      if (this.stopping.signal.aborted) return;
      const publishChannel = await connection.createConfirmChannel();
      this.watch(publishChannel, stopSession);
      await assertTopology(publishChannel);
      const publish = confirmedPublisher(publishChannel, this.config.AMQP_CONFIRM_MS, stopSession);
      const channel = await connection.createChannel();
      consumer = channel;
      this.watch(channel, stopSession);
      await channel.prefetch(this.config.CONSUMER_PREFETCH);
      const route = topology.routes.result;
      const result = await channel.consume(
        queueName(route),
        (message) => {
          if (!message) {
            stopSession();
            return;
          }
          if (!accept) return;
          const task = this.handleResult({
            body: message.content,
            retries: message.properties.headers?.['campus-retries'],
            ack: () => channel.ack(message),
            reject: () => channel.reject(message, false),
            retry: (count) =>
              publish(topology.retryExchange, retryKey(route, count), message.content, count),
          }).catch(() => {
            this.logger.warn(
              { code: 'RESULT_DELIVERY_INTERRUPTED' },
              'result_delivery_interrupted',
            );
            stopSession();
          });
          inflight.add(task);
          void task.then(() => inflight.delete(task));
        },
        { noAck: false },
      );
      consumerTag = result.consumerTag;
      if (!this.stopping.signal.aborted && !closed) {
        this.publish = publish;
        onReady();
        this.logger.info('broker_connected');
        await disconnect.promise;
      }
    } finally {
      accept = false;
      this.publish = undefined;
      this.disconnect = undefined;
      if (this.stopping.signal.aborted && consumer && consumerTag) {
        try {
          await consumer.cancel(consumerTag);
        } catch {
          this.logger.warn({ code: 'CONSUMER_CANCEL_INTERRUPTED' }, 'broker_shutdown');
        }
      }
      await Promise.all(inflight);
      try {
        await connection.close();
      } catch {
        this.logger.warn({ code: 'AMQP_CLOSE_INTERRUPTED' }, 'broker_session_closed');
      }
      if (!this.stopping.signal.aborted)
        this.logger.warn({ code: 'AMQP_SESSION_ENDED' }, 'broker_disconnected');
    }
  }

  private watch(resource: ChannelModel | Channel, disconnect: () => void) {
    resource.on('error', disconnect);
    resource.once('close', disconnect);
  }
}
