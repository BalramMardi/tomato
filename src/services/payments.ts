import { z } from 'zod';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { AppError } from '../lib/errors.js';
import { sha256Hex, verifyWebhookSignature } from '../lib/hmac.js';
import { isUniqueConstraintError } from '../queue/queue.js';
import type { OrderRecord } from '../types.js';

const paymentWebhookSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    order_id: z.string().min(1),
    amount: z.number().nonnegative(),
  }),
});

export class PaymentService {
  constructor(
    private readonly config: Config,
    private readonly db: Database,
    private readonly eventBus: EventBus,
  ) {}

  async handleWebhook(params: {
    rawBody: Buffer;
    signatureHeader: string | undefined;
    parsedBody: unknown;
  }): Promise<{ ok: boolean; duplicate: boolean; event_id: string; order_id: string; payment_status: string; order_status: string }> {
    const { rawBody, signatureHeader, parsedBody } = params;

    // 1. Verify HMAC-SHA256 signature and timestamp replay window over exact raw bytes
    verifyWebhookSignature({
      secret: this.config.paymentWebhookSecret,
      header: signatureHeader,
      rawBody,
      toleranceSeconds: this.config.webhookToleranceSeconds,
    });

    // 2. Validate payload structure
    const event = paymentWebhookSchema.parse(parsedBody);
    const payloadHash = sha256Hex(rawBody);
    const now = Date.now();

    // 3. Process idempotently inside a transaction keyed by webhook_events.event_id
    let publishedStatusChange: { order_id: string; status: string; payment_status: string } | null = null;
    let responsePayload: {
      ok: boolean;
      duplicate: boolean;
      event_id: string;
      order_id: string;
      payment_status: string;
      order_status: string;
    } | null = null;

    try {
      await this.db.withTransaction(async (tx) => {
        const existingEvent = await tx.get<{ event_id: string; order_id: string }>(
          `SELECT event_id, order_id FROM webhook_events WHERE event_id = ?`,
          [event.id],
        );
        if (existingEvent) {
          const order = await tx.get<OrderRecord>(`SELECT * FROM orders WHERE id = ?`, [
            existingEvent.order_id || event.data.order_id,
          ]);
          responsePayload = {
            ok: true,
            duplicate: true,
            event_id: event.id,
            order_id: event.data.order_id,
            payment_status: order?.payment_status ?? 'UNKNOWN',
            order_status: order?.status ?? 'UNKNOWN',
          };
          return;
        }

        const order = await tx.get<OrderRecord>(
          this.db.kind === 'postgres'
            ? `SELECT * FROM orders WHERE id = ? FOR UPDATE`
            : `SELECT * FROM orders WHERE id = ?`,
          [event.data.order_id],
        );
        if (!order) {
          throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${event.data.order_id} not found`);
        }

        if (event.type === 'payment.succeeded') {
          if (Math.abs(event.data.amount - Number(order.total)) > 0.01) {
            throw new AppError(
              400,
              'AMOUNT_MISMATCH',
              `Webhook amount ${event.data.amount} does not match order total ${order.total}`,
              { expected_amount: Number(order.total), received_amount: event.data.amount },
            );
          }

          const nextStatus = order.status === 'PLACED' ? 'ACCEPTED' : order.status;
          const nextAcceptedAt = order.status === 'PLACED' ? now : order.accepted_at;

          await tx.run(
            `UPDATE orders
             SET payment_status = 'SUCCEEDED', status = ?, accepted_at = ?, updated_at = ?
             WHERE id = ?`,
            [nextStatus, nextAcceptedAt, now, order.id],
          );

          await tx.run(
            `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
             VALUES (?, 'PAYMENT_SUCCEEDED', ?, ?, ?, 'payment_provider', ?, ?)`,
            [
              order.id,
              order.status,
              nextStatus,
              event.id,
              JSON.stringify({ amount: event.data.amount, webhook_event_id: event.id }),
              now,
            ],
          );

          await tx.run(
            `INSERT INTO webhook_events (event_id, event_type, order_id, payload_hash, status, received_at, processed_at)
             VALUES (?, ?, ?, ?, 'PROCESSED', ?, ?)`,
            [event.id, event.type, order.id, payloadHash, now, now],
          );

          publishedStatusChange = {
            order_id: order.id,
            status: nextStatus,
            payment_status: 'SUCCEEDED',
          };
          responsePayload = {
            ok: true,
            duplicate: false,
            event_id: event.id,
            order_id: order.id,
            payment_status: 'SUCCEEDED',
            order_status: nextStatus,
          };
          return;
        }

        if (event.type === 'payment.failed') {
          await tx.run(
            `UPDATE orders SET payment_status = 'FAILED', updated_at = ? WHERE id = ? AND payment_status != 'SUCCEEDED'`,
            [now, order.id],
          );
          await tx.run(
            `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
             VALUES (?, 'PAYMENT_FAILED', ?, ?, ?, 'payment_provider', ?, ?)`,
            [
              order.id,
              order.status,
              order.status,
              event.id,
              JSON.stringify({ amount: event.data.amount, webhook_event_id: event.id }),
              now,
            ],
          );
          await tx.run(
            `INSERT INTO webhook_events (event_id, event_type, order_id, payload_hash, status, received_at, processed_at)
             VALUES (?, ?, ?, ?, 'PROCESSED', ?, ?)`,
            [event.id, event.type, order.id, payloadHash, now, now],
          );
          publishedStatusChange = {
            order_id: order.id,
            status: order.status,
            payment_status: 'FAILED',
          };
          responsePayload = {
            ok: true,
            duplicate: false,
            event_id: event.id,
            order_id: order.id,
            payment_status: 'FAILED',
            order_status: order.status,
          };
          return;
        }

        // Ignore unknown event types idempotently
        await tx.run(
          `INSERT INTO webhook_events (event_id, event_type, order_id, payload_hash, status, received_at, processed_at)
           VALUES (?, ?, ?, ?, 'IGNORED', ?, ?)`,
          [event.id, event.type, order.id, payloadHash, now, now],
        );
        responsePayload = {
          ok: true,
          duplicate: false,
          event_id: event.id,
          order_id: order.id,
          payment_status: order.payment_status,
          order_status: order.status,
        };
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        const order = await this.db.get<OrderRecord>(`SELECT * FROM orders WHERE id = ?`, [
          event.data.order_id,
        ]);
        return {
          ok: true,
          duplicate: true,
          event_id: event.id,
          order_id: event.data.order_id,
          payment_status: order?.payment_status ?? 'UNKNOWN',
          order_status: order?.status ?? 'UNKNOWN',
        };
      }
      throw err;
    }

    if (publishedStatusChange) {
      const change = publishedStatusChange as {
        order_id: string;
        status: string;
        payment_status: string;
      };
      await this.eventBus.publishOrderEvent({
        event: 'payment',
        order_id: change.order_id,
        data: {
          status: change.status,
          payment_status: change.payment_status,
          webhook_event_id: event.id,
        },
        ts: new Date(now).toISOString(),
      });
      await this.eventBus.publishOrderEvent({
        event: 'status',
        order_id: change.order_id,
        data: {
          status: change.status,
          payment_status: change.payment_status,
        },
        ts: new Date(now).toISOString(),
      });
    }

    return responsePayload!;
  }
}
