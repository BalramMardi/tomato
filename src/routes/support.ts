import { Router } from 'express';
import { z } from 'zod';
import type { Config } from '../config.js';
import { requireAuth, type AuthenticatedRequest } from '../lib/auth.js';
import { asyncHandler } from '../lib/errors.js';
import type { AiSupportService } from '../services/ai-support.js';

const askSchema = z.object({
  order_id: z.string().min(1),
  question: z.string().min(1).max(1000),
});

export function createSupportRouter(
  config: Config,
  aiSupportService: AiSupportService,
): Router {
  const router = Router();

  router.post(
    '/ask',
    requireAuth(config.jwtSecret),
    asyncHandler(async (req: AuthenticatedRequest, res) => {
      const body = askSchema.parse(req.body);
      const answer = await aiSupportService.ask({
        user: req.user!,
        orderId: body.order_id,
        question: body.question,
      });
      res.status(200).json(answer);
    }),
  );

  return router;
}
