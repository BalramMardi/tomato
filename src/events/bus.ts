import type { RealtimeEvent } from '../types.js';

export type EventListener = (event: RealtimeEvent) => void;
export type WorkerWakeListener = () => void;

export interface EventBus {
  readonly kind: 'memory' | 'redis';
  publishOrderEvent(event: RealtimeEvent): Promise<void>;
  subscribeOrder(orderId: string, listener: EventListener): () => void;
  notifyDispatchQueue(): Promise<void>;
  onDispatchQueueWake(listener: WorkerWakeListener): () => void;
  close(): Promise<void>;
}
