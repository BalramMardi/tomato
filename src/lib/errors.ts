import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function formatErrorResponse(
  code: string,
  message: string,
  requestId: string,
  details?: unknown,
) {
  return {
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
      request_id: requestId,
    },
  };
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const requestId = (req as Request & { requestId?: string }).requestId || 'unknown';

  if (err instanceof AppError) {
    res.status(err.statusCode).json(
      formatErrorResponse(err.code, err.message, requestId, err.details),
    );
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json(
      formatErrorResponse(
        'VALIDATION_ERROR',
        'Request validation failed',
        requestId,
        err.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      ),
    );
    return;
  }

  if (err instanceof SyntaxError && 'body' in err) {
    res.status(400).json(
      formatErrorResponse('INVALID_JSON', 'Malformed JSON request body', requestId),
    );
    return;
  }

  const message = err instanceof Error ? err.message : 'Internal server error';
  console.error(`[${requestId}] Unhandled error:`, err);
  res.status(500).json(
    formatErrorResponse('INTERNAL_ERROR', process.env.NODE_ENV === 'production' ? 'Internal server error' : message, requestId),
  );
}

export function notFoundHandler(req: Request, res: Response): void {
  const requestId = (req as Request & { requestId?: string }).requestId || 'unknown';
  res.status(404).json(
    formatErrorResponse('NOT_FOUND', `Route ${req.method} ${req.path} not found`, requestId),
  );
}

export type AsyncRouteHandler = (req: Request, res: Response, next: NextFunction) => Promise<void>;

export function asyncHandler(fn: AsyncRouteHandler) {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
