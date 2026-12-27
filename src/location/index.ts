import type { Config } from '../config.js';
import { MemoryLocationStore } from './memory.js';
import { RedisLocationStore } from './redis.js';
import type { LocationStore } from './store.js';

export function createLocationStore(config: Config): LocationStore {
  if (config.redisUrl) {
    return new RedisLocationStore(config.redisUrl, config.locationOfflineThresholdMs);
  }
  return new MemoryLocationStore(config.locationOfflineThresholdMs);
}

export type { LocationStore, LocationUpdateInput, LocationUpdateResult } from './store.js';
