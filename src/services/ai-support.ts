import type { Config } from "../config.js";
import type { Database } from "../db/index.js";
import type { LocationStore } from "../location/index.js";
import { AppError } from "../lib/errors.js";
import { formatEtaText, haversineKm } from "../lib/geo.js";
import type {
  AuthUser,
  DelayReason,
  OrderEventRecord,
  OrderRecord,
} from "../types.js";
import type { OrderService } from "./orders.js";

const LLM_PROVIDER_CONFIG = {
  openai: {
    url: "https://api.openai.com/v1/chat/completions",
    mode: "openai_tools" as const,
    label: "OpenAI",
  },
  gemini: {
    url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    mode: "gemini_tools" as const,
    label: "Gemini",
  },
};

export interface ToolCallTrace {
  tool: string;
  arguments: Record<string, unknown>;
  result: Record<string, unknown>;
}

export interface DelayClassification {
  order_id: string;
  status: string;
  delay_reason: DelayReason;
  delay_seconds: number;
  summary: string;
  evidence: Record<string, unknown>;
}

export class AiSupportService {
  constructor(
    private readonly config: Config,
    private readonly db: Database,
    private readonly locationStore: LocationStore,
    private readonly orderService: OrderService,
  ) {}

  private async toolGetOrderStatus(
    orderId: string,
  ): Promise<Record<string, unknown>> {
    const order = await this.db.get<OrderRecord>(
      `SELECT * FROM orders WHERE id = ?`,
      [orderId],
    );
    if (!order) {
      return { found: false, error: "Order not found" };
    }
    return {
      found: true,
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      total: Number(order.total),
      currency: order.currency,
      assigned_rider_id: order.assigned_rider_id,
      is_batched: Boolean(order.is_batched),
      eta_seconds: order.eta_seconds,
      eta_text: formatEtaText(order.eta_seconds),
      cancel_reason: order.cancel_reason,
      created_at: new Date(order.created_at).toISOString(),
      accepted_at: order.accepted_at
        ? new Date(order.accepted_at).toISOString()
        : null,
      ready_at: order.ready_at ? new Date(order.ready_at).toISOString() : null,
      assigned_at: order.assigned_at
        ? new Date(order.assigned_at).toISOString()
        : null,
      picked_up_at: order.picked_up_at
        ? new Date(order.picked_up_at).toISOString()
        : null,
      delivered_at: order.delivered_at
        ? new Date(order.delivered_at).toISOString()
        : null,
    };
  }

  private async toolGetRiderLocationAndEta(
    orderId: string,
  ): Promise<Record<string, unknown>> {
    const order = await this.db.get<OrderRecord>(
      `SELECT * FROM orders WHERE id = ?`,
      [orderId],
    );
    if (!order) return { found: false };
    if (!order.assigned_rider_id) {
      return {
        found: true,
        rider_assigned: false,
        rider_online: false,
        rider_location: null,
        eta_seconds: order.eta_seconds,
        eta_text: formatEtaText(order.eta_seconds),
      };
    }

    const loc = await this.locationStore.getRiderLocation(
      order.assigned_rider_id,
    );
    const target =
      order.status === "READY"
        ? { lat: order.pickup_lat, lng: order.pickup_lng }
        : { lat: order.dropoff_lat, lng: order.dropoff_lng };

    return {
      found: true,
      rider_assigned: true,
      rider_id: order.assigned_rider_id,
      rider_online: loc !== null,
      rider_location: loc
        ? {
            lat: loc.lat,
            lng: loc.lng,
            speed_mps: loc.speed_mps,
            last_seen_at: new Date(loc.last_seen_ms).toISOString(),
            distance_to_target_km: Number(
              haversineKm({ lat: loc.lat, lng: loc.lng }, target).toFixed(2),
            ),
          }
        : null,
      eta_seconds: order.eta_seconds,
      eta_text: formatEtaText(order.eta_seconds),
    };
  }

  private async toolGetOrderTimeline(
    orderId: string,
  ): Promise<Record<string, unknown>> {
    const events = await this.db.all<OrderEventRecord>(
      `SELECT * FROM order_events WHERE order_id = ? ORDER BY id ASC LIMIT 30`,
      [orderId],
    );
    return {
      event_count: events.length,
      events: events.map((e) => ({
        event_type: e.event_type,
        from_status: e.from_status,
        to_status: e.to_status,
        created_at: new Date(e.created_at).toISOString(),
      })),
    };
  }

  async classifyDelay(
    orderId: string,
    nowMs = Date.now(),
  ): Promise<DelayClassification> {
    const order = await this.db.get<OrderRecord>(
      `SELECT * FROM orders WHERE id = ?`,
      [orderId],
    );
    if (!order) {
      throw new AppError(404, "ORDER_NOT_FOUND", `Order ${orderId} not found`);
    }

    const offerStats = await this.db.get<{
      total: number | string;
      expired: number | string;
    }>(
      `SELECT COUNT(*) as total,
              SUM(CASE WHEN status = 'EXPIRED' THEN 1 ELSE 0 END) as expired
       FROM offers WHERE order_id = ?`,
      [orderId],
    );
    const totalOffers = Number(offerStats?.total ?? 0);
    const expiredOffers = Number(offerStats?.expired ?? 0);

    const restaurant = await this.db.get<{ avg_prep_seconds: number }>(
      `SELECT avg_prep_seconds FROM restaurants WHERE id = ?`,
      [order.restaurant_id],
    );
    const expectedPrepSec = restaurant?.avg_prep_seconds ?? 900;

    let reason: DelayReason = "ON_TIME";
    let delaySeconds = 0;
    let summary = "Order is progressing within expected delivery SLA.";
    const evidence: Record<string, unknown> = {
      status: order.status,
      total_offers: totalOffers,
      expired_offers: expiredOffers,
    };

    if (order.status === "DELIVERED") {
      reason = "COMPLETED";
      summary = "Order has been delivered.";
    } else if (order.status === "CANCELLED") {
      reason = "CANCELLED";
      summary = order.cancel_reason
        ? `Order was cancelled: ${order.cancel_reason}.`
        : "Order was cancelled.";
    } else if (order.status === "PLACED") {
      const waitSec = Math.floor((nowMs - order.created_at) / 1000);
      evidence.waiting_seconds = waitSec;
      if (order.payment_status !== "SUCCEEDED" && waitSec > 120) {
        reason = "PAYMENT_PENDING";
        delaySeconds = waitSec - 120;
        summary = `Order has been waiting ${Math.round(waitSec / 60)} min for payment confirmation.`;
      } else {
        summary = `Order is placed (payment status: ${order.payment_status}).`;
      }
    } else if (order.status === "ACCEPTED") {
      const prepElapsedSec = Math.floor(
        (nowMs - (order.accepted_at ?? order.created_at)) / 1000,
      );
      evidence.prep_elapsed_seconds = prepElapsedSec;
      evidence.expected_prep_seconds = expectedPrepSec;
      if (prepElapsedSec > expectedPrepSec) {
        reason = "KITCHEN_PREP_DELAY";
        delaySeconds = prepElapsedSec - expectedPrepSec;
        summary = `Kitchen preparation has exceeded the expected ${Math.round(expectedPrepSec / 60)} min by ${Math.round(delaySeconds / 60)} min.`;
      } else {
        summary = `Kitchen is preparing your order (${Math.round(prepElapsedSec / 60)} min elapsed).`;
      }
    } else if (order.status === "READY") {
      const readyWaitSec = Math.floor(
        (nowMs - (order.ready_at ?? order.updated_at)) / 1000,
      );
      evidence.ready_wait_seconds = readyWaitSec;
      if (order.assigned_rider_id) {
        const riderOnline = await this.locationStore.isRiderOnline(
          order.assigned_rider_id,
          nowMs,
        );
        evidence.rider_online = riderOnline;
        const sinceAssignSec = Math.floor(
          (nowMs - (order.assigned_at ?? nowMs)) / 1000,
        );
        if (!riderOnline) {
          reason = "RIDER_OFFLINE";
          delaySeconds = sinceAssignSec;
          summary = `Assigned rider ${order.assigned_rider_id} has gone offline (silent for over 60 seconds).`;
        } else if (sinceAssignSec > 300) {
          reason = "PICKUP_DELAY";
          delaySeconds = sinceAssignSec - 300;
          summary = `Rider ${order.assigned_rider_id} has been assigned for ${Math.round(sinceAssignSec / 60)} min and has not picked up the order yet.`;
        } else {
          summary = `Order is ready and assigned to rider ${order.assigned_rider_id}, heading to the restaurant.`;
        }
      } else if (expiredOffers >= 2) {
        reason = "DISPATCH_TIMEOUT_CHURN";
        delaySeconds = readyWaitSec;
        summary = `${expiredOffers} rider offers expired without acceptance while trying to assign a rider.`;
      } else if (readyWaitSec > 60) {
        reason = "NO_RIDER_AVAILABLE";
        delaySeconds = readyWaitSec - 60;
        summary =
          totalOffers === 0
            ? "No nearby riders with spare capacity are currently available to accept this order."
            : `Waiting for a nearby rider to accept the dispatch offer (${expiredOffers} expired so far).`;
      } else {
        summary =
          "Order is ready and our dispatch system is assigning the nearest available rider.";
      }
    } else if (order.status === "PICKED_UP") {
      const transitSec = Math.floor(
        (nowMs - (order.picked_up_at ?? order.updated_at)) / 1000,
      );
      evidence.transit_seconds = transitSec;
      if (order.assigned_rider_id) {
        const loc = await this.locationStore.getRiderLocation(
          order.assigned_rider_id,
          nowMs,
        );
        evidence.rider_online = loc !== null;
        if (!loc) {
          reason = "RIDER_OFFLINE";
          delaySeconds = transitSec;
          summary = `Assigned rider ${order.assigned_rider_id} stopped sending location pings over 60 seconds ago.`;
        } else if (
          (loc.speed_mps !== null && loc.speed_mps < 3.0) ||
          transitSec > 1800
        ) {
          reason = "TRAFFIC_OR_ROUTE_DELAY";
          delaySeconds = Math.max(0, transitSec - 1200);
          summary = `Rider is on the way, but moving slower than usual (likely traffic or route delay).`;
        } else {
          summary = `Rider is en route with your order (ETA: ${formatEtaText(order.eta_seconds) ?? "calculating"}).`;
        }
      }
    }

    await this.db.run(
      `UPDATE orders SET delay_reason = ? WHERE id = ? AND (delay_reason IS NULL OR delay_reason != ?)`,
      [reason, orderId, reason],
    );

    return {
      order_id: orderId,
      status: order.status,
      delay_reason: reason,
      delay_seconds: delaySeconds,
      summary,
      evidence,
    };
  }

  async ask(params: {
    user: AuthUser;
    orderId: string;
    question: string;
  }): Promise<{
    order_id: string;
    question: string;
    answer: string;
    grounded_status: string;
    delay_reason: DelayReason;
    delay_summary: string;
    eta_seconds: number | null;
    tool_calls: ToolCallTrace[];
    mode: "openai_tools" | "gemini_tools" | "grounded_tools";
  }> {
    const { user, orderId, question } = params;
    // Enforce authorization identically to GET /api/orders/:id
    await this.orderService.getOrderForUser(orderId, user, false);

    // Execute real grounded tools first (always guaranteed accurate)
    const statusResult = await this.toolGetOrderStatus(orderId);
    const riderResult = await this.toolGetRiderLocationAndEta(orderId);
    const timelineResult = await this.toolGetOrderTimeline(orderId);
    const delayResult = await this.classifyDelay(orderId);

    const toolCalls: ToolCallTrace[] = [
      {
        tool: "get_order_status",
        arguments: { order_id: orderId },
        result: statusResult,
      },
      {
        tool: "get_rider_location_and_eta",
        arguments: { order_id: orderId },
        result: riderResult,
      },
      {
        tool: "get_order_timeline",
        arguments: { order_id: orderId },
        result: timelineResult,
      },
      {
        tool: "classify_delay_reason",
        arguments: { order_id: orderId },
        result: delayResult as unknown as Record<string, unknown>,
      },
    ];

    const status = String(statusResult.status);
    const etaSeconds =
      typeof statusResult.eta_seconds === "number"
        ? statusResult.eta_seconds
        : null;

    // Optional LLM synthesis strictly grounded in tool outputs (never switches providers silently)
    if (this.config.llmProvider !== "none") {
      const provider = LLM_PROVIDER_CONFIG[this.config.llmProvider];
      const apiKey =
        this.config.llmProvider === "openai"
          ? this.config.openAiApiKey
          : this.config.geminiApiKey;
      const model =
        this.config.llmProvider === "openai"
          ? this.config.openAiModel
          : this.config.geminiModel;

      if (!apiKey) {
        console.warn(
          `${provider.label} provider selected but no API key is configured; falling back to deterministic grounded response.`,
        );
      } else {
        try {
          const llmAnswer = await this.synthesizeWithLlm({
            url: provider.url,
            label: provider.label,
            apiKey,
            model,
            question,
            toolCalls,
            expectedStatus: status,
          });
          if (llmAnswer) {
            return {
              order_id: orderId,
              question,
              answer: llmAnswer,
              grounded_status: status,
              delay_reason: delayResult.delay_reason,
              delay_summary: delayResult.summary,
              eta_seconds: etaSeconds,
              tool_calls: toolCalls,
              mode: provider.mode,
            };
          }
        } catch (err) {
          const detail = err instanceof Error ? err.message : "unknown error";
          console.warn(
            `${provider.label} synthesis failed (${detail}); falling back to deterministic grounded response.`,
          );
        }
      }
    }

    const answer = this.composeGroundedAnswer({
      question,
      statusResult,
      riderResult,
      delayResult,
    });

    return {
      order_id: orderId,
      question,
      answer,
      grounded_status: status,
      delay_reason: delayResult.delay_reason,
      delay_summary: delayResult.summary,
      eta_seconds: etaSeconds,
      tool_calls: toolCalls,
      mode: "grounded_tools",
    };
  }

  private composeGroundedAnswer(params: {
    question: string;
    statusResult: Record<string, unknown>;
    riderResult: Record<string, unknown>;
    delayResult: DelayClassification;
  }): string {
    const { question, statusResult, riderResult, delayResult } = params;
    const q = question.toLowerCase();
    const orderId = String(statusResult.order_id);
    const status = String(statusResult.status);
    const paymentStatus = String(statusResult.payment_status);
    const etaText = statusResult.eta_text
      ? String(statusResult.eta_text)
      : null;
    const riderId = statusResult.assigned_rider_id
      ? String(statusResult.assigned_rider_id)
      : null;
    const riderLoc = riderResult.rider_location as {
      distance_to_target_km?: number;
      lat?: number;
      lng?: number;
    } | null;

    const parts: string[] = [];

    // Grounded status line (always references exact DB status)
    if (status === "PLACED") {
      parts.push(
        `Order ${orderId} is currently in status PLACED (payment status: ${paymentStatus}).`,
      );
    } else if (status === "ACCEPTED") {
      parts.push(
        `Order ${orderId} is currently in status ACCEPTED and is being prepared by the restaurant.`,
      );
    } else if (status === "READY") {
      if (riderId) {
        const distPart =
          riderLoc?.distance_to_target_km !== undefined
            ? ` and is about ${riderLoc.distance_to_target_km} km from the restaurant`
            : "";
        parts.push(
          `Order ${orderId} is READY for pickup. Rider ${riderId} is assigned${distPart}.`,
        );
      } else {
        parts.push(
          `Order ${orderId} is READY for pickup and is awaiting rider assignment.`,
        );
      }
    } else if (status === "PICKED_UP") {
      const distPart =
        riderLoc?.distance_to_target_km !== undefined
          ? ` (${riderLoc.distance_to_target_km} km away)`
          : "";
      parts.push(
        `Order ${orderId} has been PICKED_UP by rider ${riderId}${distPart} and is on the way to you.`,
      );
    } else if (status === "DELIVERED") {
      parts.push(`Order ${orderId} has been DELIVERED.`);
    } else if (status === "CANCELLED") {
      parts.push(
        `Order ${orderId} is CANCELLED${statusResult.cancel_reason ? ` (${String(statusResult.cancel_reason)})` : ""}.`,
      );
    }

    if (etaText && status !== "DELIVERED" && status !== "CANCELLED") {
      parts.push(`Current estimated arrival: ${etaText}.`);
    }

    const askingAboutDelay =
      q.includes("late") ||
      q.includes("delay") ||
      q.includes("slow") ||
      q.includes("why") ||
      q.includes("long");

    if (
      askingAboutDelay ||
      (delayResult.delay_reason !== "ON_TIME" &&
        delayResult.delay_reason !== "COMPLETED")
    ) {
      parts.push(
        `Delay classification: ${delayResult.delay_reason}. ${delayResult.summary}`,
      );
    }

    return parts.join(" ");
  }

  private async synthesizeWithLlm(params: {
    url: string;
    label: string;
    apiKey: string;
    model: string;
    question: string;
    toolCalls: ToolCallTrace[];
    expectedStatus: string;
  }): Promise<string | null> {
    const { url, label, apiKey, model, question, toolCalls, expectedStatus } =
      params;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          messages: [
            {
              role: "system",
              content:
                "You are Tomato order support. Answer concisely using ONLY the provided tool call outputs. Always state the exact order status string verbatim. Never invent statuses, ETAs, or facts not present in the tool outputs.",
            },
            {
              role: "user",
              content: JSON.stringify({ question, tool_outputs: toolCalls }),
            },
          ],
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        console.warn(
          `${label} returned HTTP ${res.status}; falling back to deterministic grounded response.`,
        );
        return null;
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const text = data.choices?.[0]?.message?.content?.trim();
      // Guardrail: reject any LLM reply that omits the real status verbatim
      if (!text || !text.includes(expectedStatus)) {
        console.warn(
          `${label} reply failed grounding check; falling back to deterministic grounded response.`,
        );
        return null;
      }
      return text;
    } finally {
      clearTimeout(timer);
    }
  }

  async getOpsDelaysReport(): Promise<{
    generated_at: string;
    counts: Record<string, number>;
    delayed_orders: DelayClassification[];
  }> {
    const activeOrders = await this.db.all<{ id: string }>(
      `SELECT id FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY created_at ASC LIMIT 200`,
    );
    const counts: Record<string, number> = {};
    const delayed: DelayClassification[] = [];
    const now = Date.now();

    for (const row of activeOrders) {
      const classification = await this.classifyDelay(row.id, now);
      counts[classification.delay_reason] =
        (counts[classification.delay_reason] ?? 0) + 1;
      if (classification.delay_reason !== "ON_TIME") {
        delayed.push(classification);
      }
    }

    return {
      generated_at: new Date(now).toISOString(),
      counts,
      delayed_orders: delayed,
    };
  }
}
