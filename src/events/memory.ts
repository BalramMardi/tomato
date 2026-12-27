import { EventEmitter } from 'node:events';
import type { RealtimeEvent } from '../types.js';
import type { EventBus, EventListener, WorkerWakeListener } from './bus.js';

export class MemoryEventBus implements EventBus {
  public readonly kind = 'memory' as const;
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  async publishOrderEvent(event: RealtimeEvent): Promise<void> {
    this.emitter.emit(`order:${event.order_id}`, event);
  }

  subscribeOrder(orderId: string, listener: EventListener): () => void {
    const channel = `order:${orderId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  async notifyDispatchQueue(): Promise<void> {
    this.emitter.emit('dispatch:wake');
  }

  onDispatchQueueWake(listener: WorkerWakeListener): () => void {
    this.emitter.on('dispatch:wake', listener);
    return () => {
      this.emitter.off('dispatch:wake', listener);
    };
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}
