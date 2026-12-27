import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { LocationStore } from '../location/index.js';
import type { JobQueue } from '../queue/queue.js';
import type { DispatchService } from '../services/dispatch.js';
import type { JobRecord } from '../types.js';

export class DispatchWorker {
  private running = false;
  private processing = false;
  private wakeAgain = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private unsubscribeWake: (() => void) | null = null;

  constructor(
    private readonly config: Config,
    private readonly db: Database,
    private readonly locationStore: LocationStore,
    private readonly eventBus: EventBus,
    private readonly jobQueue: JobQueue,
    private readonly dispatchService: DispatchService,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;

    this.unsubscribeWake = this.eventBus.onDispatchQueueWake(() => {
      this.trigger();
    });

    this.pollTimer = setInterval(() => {
      this.trigger();
    }, this.config.dispatchPollIntervalMs);
    this.pollTimer.unref?.();

    this.sweepTimer = setInterval(() => {
      this.sweepOfflineRiders().catch((err) => {
        console.error('[worker] offline sweep error:', err);
      });
    }, this.config.locationSweepIntervalMs);
    this.sweepTimer.unref?.();

    // Kick off immediately for any pending jobs left in DB
    this.trigger();
  }

  private trigger(): void {
    if (!this.running) return;
    if (this.processing) {
      this.wakeAgain = true;
      return;
    }
    this.processing = true;
    this.drainQueue()
      .catch((err) => {
        console.error('[worker] queue drain error:', err);
      })
      .finally(() => {
        this.processing = false;
        if (this.wakeAgain && this.running) {
          this.wakeAgain = false;
          setImmediate(() => this.trigger());
        }
      });
  }

  private async drainQueue(): Promise<void> {
    while (this.running) {
      const jobs = await this.jobQueue.claimBatch(25, Date.now());
      if (jobs.length === 0) break;

      await Promise.all(jobs.map((job) => this.executeJob(job)));
    }
  }

  private async executeJob(job: JobRecord): Promise<void> {
    try {
      const payload = JSON.parse(job.payload_json) as Record<string, unknown>;
      if (job.type === 'dispatch_order') {
        await this.dispatchService.processDispatchJob(
          payload as { order_id: string; tried_rider_ids?: string[]; retry_count?: number },
        );
      } else if (job.type === 'offer_timeout') {
        await this.dispatchService.processOfferTimeoutJob(
          payload as { offer_id: string; order_id: string; rider_id: string },
        );
      }
      await this.jobQueue.complete(job.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.jobQueue.failOrRetry(job, msg);
    }
  }

  async sweepOfflineRiders(nowMs = Date.now()): Promise<string[]> {
    const wentOffline = await this.locationStore.sweepOffline(nowMs);
    if (wentOffline.length > 0) {
      const placeholders = wentOffline.map(() => '?').join(',');
      await this.db.run(
        `UPDATE riders SET status = 'OFFLINE', updated_at = ? WHERE id IN (${placeholders}) AND status = 'ONLINE'`,
        [nowMs, ...wentOffline],
      );
    }
    return wentOffline;
  }

  stop(): void {
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.unsubscribeWake) {
      this.unsubscribeWake();
      this.unsubscribeWake = null;
    }
  }
}
