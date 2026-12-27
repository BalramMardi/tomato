import type { Server as HttpServer } from 'node:http';
import type { Request, Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import type { Config } from '../config.js';
import type { EventBus } from '../events/index.js';
import { verifyJwt, type AuthenticatedRequest } from '../lib/auth.js';
import { AppError } from '../lib/errors.js';
import type { OrderService } from '../services/orders.js';
import type { TrackingService } from '../services/tracking.js';
import type { RealtimeEvent } from '../types.js';

function writeSseEvent(res: Response, event: RealtimeEvent): void {
  res.write(`event: ${event.event}\n`);
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

export class RealtimeGateway {
  private wss: WebSocketServer | null = null;
  private activeSseConnections = 0;
  private activeWsConnections = 0;

  constructor(
    private readonly config: Config,
    private readonly eventBus: EventBus,
    private readonly orderService: OrderService,
    private readonly trackingService: TrackingService,
  ) {}

  async handleSseTrack(req: AuthenticatedRequest, res: Response): Promise<void> {
    const orderId = req.params.id;
    const user = req.user!;

    // Authorize identical to GET /api/orders/:id before opening stream
    const snapshot = await this.orderService.getOrderForUser(orderId, user, false);

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    this.activeSseConnections += 1;

    // Emit immediate snapshot event so subscribers have current order + rider + ETA right away
    writeSseEvent(res, {
      event: 'snapshot',
      order_id: orderId,
      data: snapshot as unknown as Record<string, unknown>,
      ts: new Date().toISOString(),
    });

    const unsubscribe = this.eventBus.subscribeOrder(orderId, (evt) => {
      if (!res.writableEnded) {
        writeSseEvent(res, evt);
      }
    });

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) {
        res.write(`: heartbeat ${new Date().toISOString()}\n\n`);
      }
    }, 15_000);
    heartbeat.unref?.();

    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
      this.activeSseConnections = Math.max(0, this.activeSseConnections - 1);
    };

    req.on('close', cleanup);
    res.on('error', cleanup);
  }

  attachWebSocket(server: HttpServer): void {
    this.wss = new WebSocketServer({ noServer: true });

    server.on('upgrade', (request, socket, head) => {
      const host = request.headers.host || 'localhost';
      const url = new URL(request.url || '/', `http://${host}`);
      const match = url.pathname.match(/^\/ws\/orders\/([^/]+)\/track$/);
      if (!match) {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }

      const orderId = decodeURIComponent(match[1]);
      const authHeader = request.headers.authorization;
      const bearer =
        typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
          ? authHeader.slice('Bearer '.length).trim()
          : null;
      const token = bearer || url.searchParams.get('token');

      if (!token) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      let user;
      try {
        user = verifyJwt(token, this.config.jwtSecret);
      } catch {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      this.orderService
        .getOrderForUser(orderId, user, false)
        .then((snapshot) => {
          this.wss!.handleUpgrade(request, socket, head, (ws) => {
            this.handleWsConnection(ws, orderId, snapshot as unknown as Record<string, unknown>);
          });
        })
        .catch((err) => {
          const code = err instanceof AppError ? err.statusCode : 403;
          const text = code === 404 ? 'Not Found' : 'Forbidden';
          socket.write(`HTTP/1.1 ${code} ${text}\r\n\r\n`);
          socket.destroy();
        });
    });
  }

  private handleWsConnection(
    ws: WebSocket,
    orderId: string,
    snapshot: Record<string, unknown>,
  ): void {
    this.activeWsConnections += 1;

    ws.send(
      JSON.stringify({
        event: 'snapshot',
        order_id: orderId,
        data: snapshot,
        ts: new Date().toISOString(),
      } satisfies RealtimeEvent),
    );

    const unsubscribe = this.eventBus.subscribeOrder(orderId, (evt) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(evt));
      }
    });

    const pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.ping();
      }
    }, 15_000);
    pingTimer.unref?.();

    const cleanup = () => {
      clearInterval(pingTimer);
      unsubscribe();
      this.activeWsConnections = Math.max(0, this.activeWsConnections - 1);
    };

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  getMetrics() {
    return {
      active_sse_connections: this.activeSseConnections,
      active_ws_connections: this.activeWsConnections,
    };
  }

  async close(): Promise<void> {
    if (!this.wss) return;
    for (const client of this.wss.clients) {
      client.close();
    }
    await new Promise<void>((resolve) => {
      this.wss!.close(() => resolve());
    });
    this.wss = null;
  }
}

export type { Request };
