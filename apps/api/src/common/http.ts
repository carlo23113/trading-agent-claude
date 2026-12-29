import {
  Catch,
  HttpException,
  Logger,
  UnprocessableEntityException,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

export interface RequestUser {
  id: string;
  email: string;
  role: 'OWNER' | 'VIEWER' | 'REVIEWER';
  sessionId: string;
}
export interface AppRequest extends Request {
  correlationId: string;
  user?: RequestUser;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function correlation(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('x-correlation-id');
  // Only UUIDs are echoed, so a caller cannot inject text into the logs.
  const id = incoming && UUID.test(incoming) ? incoming : randomUUID();
  (req as AppRequest).correlationId = id;
  res.setHeader('x-correlation-id', id);
  next();
}

export function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  throw new UnprocessableEntityException({
    code: 'VALIDATION_FAILED',
    message: 'The request is invalid',
    details: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
  });
}

export class ErrorDto {
  @ApiProperty({ type: String, example: 'UNAUTHENTICATED' }) code!: string;
  @ApiProperty({ type: String }) message!: string;
  @ApiProperty({ type: String, format: 'uuid' }) correlationId!: string;
  @ApiProperty({ type: 'array', items: { type: 'object', additionalProperties: true } })
  details!: Record<string, unknown>[];
}

const codes: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  422: 'VALIDATION_FAILED',
  429: 'RATE_LIMITED',
  503: 'DEPENDENCY_UNAVAILABLE',
};

/** Common error envelope. Unexpected errors are logged in full and returned without detail. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger(ErrorFilter.name);

  catch(error: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const { correlationId } = http.getRequest<AppRequest>();
    // body-parser errors are plain Errors carrying a 4xx status.
    const raw = (error as { status?: unknown } | null)?.status;
    const status =
      error instanceof HttpException
        ? error.getStatus()
        : typeof raw === 'number' && raw >= 400 && raw < 500
          ? raw
          : 500;
    if (status >= 500 && !(error instanceof HttpException))
      this.logger.error({ correlationId, error: error instanceof Error ? error.stack : error });

    const body = error instanceof HttpException ? error.getResponse() : {};
    const custom = typeof body === 'object' ? (body as Partial<ErrorDto>) : {};
    res.status(status).json({
      code: custom.code ?? codes[status] ?? 'INTERNAL_ERROR',
      message:
        error instanceof HttpException
          ? String(custom.message ?? error.message)
          : status < 500
            ? 'The request could not be processed'
            : 'An unexpected error occurred',
      correlationId,
      details: custom.details ?? [],
    });
  }
}
