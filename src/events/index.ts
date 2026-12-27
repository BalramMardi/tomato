import type { Config } from '../config.js';
import type { EventBus } from './bus.js';
import { MemoryEventBus } from './memory.js';
import { RedisEventBus } from './redis.js';

export function createEventBus(config: Config): EventBus {
  if (config.redisUrl) {
    return new RedisEventBus(config.redisUrl);
  }
  return new MemoryEventBus();
}

export type { EventBus, EventListener, WorkerWakeListener } from './bus.js';
