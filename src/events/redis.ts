import { EventEmitter } from 'node:events';
import { Redis } from 'ioredis';
import type { RealtimeEvent } from '../types.js';
import type { EventBus, EventListener, WorkerWakeListener } from './bus.js';

const ORDER_CHANNEL_PREFIX = 'tomato:events:order:';
const DISPATCH_WAKE_CHANNEL = 'tomato:events:dispatch:wake';

export class RedisEventBus implements EventBus {
  public readonly kind = 'redis' as const;
  private readonly pub: Redis;
  private readonly sub: Redis;
  private readonly localEmitter = new EventEmitter();
  private readonly subscribedOrders = new Set<string>();

  constructor(redisUrl: string) {
    this.pub = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
    this.sub = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
    this.localEmitter.setMaxListeners(0);

    this.sub.subscribe(DISPATCH_WAKE_CHANNEL).catch(() => {});
    this.sub.on('message', (channel: string, message: string) => {
      if (channel === DISPATCH_WAKE_CHANNEL) {
        this.localEmitter.emit('dispatch:wake');
        return;
      }
      if (channel.startsWith(ORDER_CHANNEL_PREFIX)) {
        try {
          const parsed = JSON.parse(message) as RealtimeEvent;
          this.localEmitter.emit(`order:${parsed.order_id}`, parsed);
        } catch {
          // ignore malformed pub/sub message
        }
      }
    });
  }

  async publishOrderEvent(event: RealtimeEvent): Promise<void> {
    await this.pub.publish(`${ORDER_CHANNEL_PREFIX}${event.order_id}`, JSON.stringify(event));
  }

  subscribeOrder(orderId: string, listener: EventListener): () => void {
    const localChannel = `order:${orderId}`;
    const redisChannel = `${ORDER_CHANNEL_PREFIX}${orderId}`;
    this.localEmitter.on(localChannel, listener);
    if (!this.subscribedOrders.has(orderId)) {
      this.subscribedOrders.add(orderId);
      this.sub.subscribe(redisChannel).catch(() => {});
    }
    return () => {
      this.localEmitter.off(localChannel, listener);
      if (this.localEmitter.listenerCount(localChannel) === 0) {
        this.subscribedOrders.delete(orderId);
        this.sub.unsubscribe(redisChannel).catch(() => {});
      }
    };
  }

  async notifyDispatchQueue(): Promise<void> {
    await this.pub.publish(DISPATCH_WAKE_CHANNEL, '1');
  }

  onDispatchQueueWake(listener: WorkerWakeListener): () => void {
    this.localEmitter.on('dispatch:wake', listener);
    return () => {
      this.localEmitter.off('dispatch:wake', listener);
    };
  }

  async close(): Promise<void> {
    this.localEmitter.removeAllListeners();
    await Promise.allSettled([this.pub.quit(), this.sub.quit()]);
  }
}
