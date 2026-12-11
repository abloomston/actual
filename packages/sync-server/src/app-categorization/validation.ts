import type express from 'express';
import rateLimit from 'express-rate-limit';

import { hasApiKey, OpenRouterError } from './openrouter';
import { RateLimitedError } from './rate-limit';

/**
 * The server side of LLM categorization for budgets opened in a browser.
 *
 * Three kinds of request arrive here, and each one is the server's piece of a job
 * the browser is doing: ask whether categorization is available at all, make an
 * OpenRouter call, and hold the embedding index of the budget. The budget itself is
 * never read here — a sync server stores an encrypted log it cannot decrypt — so
 * what a transaction looks like, which categories exist, and what is worth
 * remembering all come from the client, and only the model calls and the vectors
 * stay here.
 */

/**
 * Refuse anything that is not an object the stack would send.
 *
 * This endpoint can spend the operator's OpenRouter quota, so it is deliberately
 * narrow: a known request shape, a known set of fields, and nothing that would
 * turn the server into a general OpenRouter proxy.
 */
function validateChatRequest(body: unknown):
  | {
      request: Record<string, unknown>;
    }
  | string {
  if (!body || typeof body !== 'object') {
    return 'invalid-request';
  }
  const { request } = body as { request?: unknown };
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    return 'invalid-request';
  }

  const candidate = request as Record<string, unknown>;
  if (
    typeof candidate.model !== 'string' ||
    candidate.model.length === 0 ||
    candidate.model.length > 200
  ) {
    return 'invalid-model';
  }
  if (!Array.isArray(candidate.messages) || candidate.messages.length === 0) {
    return 'invalid-messages';
  }
  if (
    candidate.maxTokens !== undefined &&
    !isBoundedNumber(candidate.maxTokens, 1, 10_000_000)
  ) {
    return 'invalid-max-tokens';
  }
  if (
    candidate.temperature !== undefined &&
    !isBoundedNumber(candidate.temperature, 0, 2)
  ) {
    return 'invalid-temperature';
  }
  return { request: candidate };
}

function validateEmbeddingRequest(body: unknown):
  | {
      request: Record<string, unknown>;
    }
  | string {
  if (!body || typeof body !== 'object') {
    return 'invalid-request';
  }
  const { request } = body as { request?: unknown };
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    return 'invalid-request';
  }

  const candidate = request as Record<string, unknown>;
  if (
    typeof candidate.model !== 'string' ||
    candidate.model.length === 0 ||
    candidate.model.length > 200
  ) {
    return 'invalid-model';
  }
  if (typeof candidate.input !== 'string' || candidate.input.length === 0) {
    return 'invalid-input';
  }
  // One transaction per request is what the stack sends; a larger call would be
  // someone using this endpoint for something else.
  if (
    candidate.dimensions !== undefined &&
    !isBoundedNumber(candidate.dimensions, 1, 8192)
  ) {
    return 'invalid-dimensions';
  }
  return { request: candidate };
}

function isBoundedNumber(value: unknown, min: number, max: number): boolean {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max
  );
}

/**
 * A limiter of its own, on top of the server-wide one: these requests cost money.
 * The ceiling is set well above what categorizing a day of transactions needs, so
 * an ordinary sync never sees it.
 */
function createRelayLimiter(): express.RequestHandler {
  return rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    legacyHeaders: false,
    standardHeaders: true,
    skipSuccessfulRequests: false,
    handler: (_req, res) => {
      res.status(429).send({ status: 'error', reason: 'too-many-requests' });
    },
  });
}

function errorResponse(error: unknown): {
  status: 'error';
  reason: string;
  message?: string;
} {
  if (error instanceof RateLimitedError) {
    // A different reason from a provider rejection, because the answer came from
    // this process: the caller is not being told the model refused it, but that
    // asking again right now cannot help.
    return {
      status: 'error',
      reason: 'rate-limited',
      message: error.message,
    };
  }
  if (error instanceof OpenRouterError) {
    return {
      status: 'error',
      reason: 'openrouter-request-failed',
      message: error.message,
    };
  }
  return {
    status: 'error',
    reason: 'categorization-failed',
    message: error instanceof Error ? error.message.slice(0, 300) : undefined,
  };
}

function statusOf(error: unknown): number {
  if (error instanceof RateLimitedError) {
    return error.status;
  }
  return error instanceof OpenRouterError ? error.status : 500;
}

export {
  createRelayLimiter,
  errorResponse,
  hasApiKey,
  statusOf,
  validateChatRequest,
  validateEmbeddingRequest,
};
