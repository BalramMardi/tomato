import { Router } from 'express';
import type { AuthenticatedRequest } from '../lib/auth.js';
import { AppError, asyncHandler } from '../lib/errors.js';
import type { PaymentService } from '../services/payments.js';

export function createPaymentsRouter(paymentService: PaymentService): Router {
  const router = Router();

  router.post(
    '/webhook',
    asyncHandler(async (req: AuthenticatedRequest, res) => {
      if (!req.rawBody) {
        throw new AppError(400, 'MISSING_RAW_BODY', 'Raw request body required for signature verification');
      }
      const signatureHeader =
        typeof req.headers['x-signature'] === 'string'
          ? req.headers['x-signature']
          : undefined;

      const result = await paymentService.handleWebhook({
        rawBody: req.rawBody,
        signatureHeader,
        parsedBody: req.body,
      });

      res.status(200).json(result);
    }),
  );

  return router;
}
