import type { OpenRouterLogFields } from './openrouter-log';

/**
 * Turning a thrown value into fields that are safe to write down.
 *
 * This lives apart from `openrouter-log.ts` because a log file is a Node
 * concept: the browser build of the categorization stack explains a failed judge
 * call too, and must not have to pull the filesystem into its bundle to say why.
 * The redaction rules are the log's own — a credential must not survive into a
 * diagnostic wherever it is written.
 */

const MAX_STRING_CHARS = 1024;
const MAX_ERROR_CHARS = 4000;

const REDACTION = '[redacted-secret]';

const SECRET_RULES: {
  pattern: RegExp;
  replace: (match: string, ...groups: string[]) => string;
}[] = [
  // OpenRouter keys (`sk-or-v1-…`), Anthropic keys and generic `sk-…` tokens.
  {
    pattern: /\bsk-[A-Za-z0-9_\-.]{6,}/g,
    replace: () => REDACTION,
  },
  // `Authorization: Bearer <token>` echoed inside an error body.
  {
    pattern: /\b(bearer|authorization|x-api-key)(\s*[:=]\s*)\S+/gi,
    replace: (_match, prefix: string, separator: string) =>
      `${prefix}${separator}${REDACTION}`,
  },
  // JSON-serialized credentials.
  {
    pattern:
      /"(apiKey|api_key|authorization|password|token)"(\s*:\s*)"[^"]*"/gi,
    replace: (_match, key: string, separator: string) =>
      `"${key}"${separator}"${REDACTION}"`,
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function truncate(value: string, maxChars: number): string {
  return value.length <= maxChars
    ? value
    : `${value.slice(0, maxChars)}…[truncated ${value.length - maxChars} chars]`;
}

function safeString(value: unknown): string {
  try {
    return typeof value === 'string' ? value : String(value);
  } catch {
    return '[unstringifiable value]';
  }
}

export function redactSecrets(value: string): string {
  let redacted = value;
  for (const { pattern, replace } of SECRET_RULES) {
    redacted = redacted.replace(pattern, replace);
  }
  return redacted;
}

/**
 * Turns any thrown value into loggable fields, including the HTTP status and
 * response body the OpenRouter SDK attaches to its error classes — the parts
 * that explain a rejected request (missing ZDR endpoint, bad key, no credits).
 */
export function describeError(error: unknown): OpenRouterLogFields {
  if (!(error instanceof Error)) {
    return {
      name: 'UnknownError',
      message: redactSecrets(truncate(safeString(error), MAX_ERROR_CHARS)),
    };
  }

  const described: OpenRouterLogFields = {
    name: error.name,
    message: redactSecrets(truncate(error.message, MAX_ERROR_CHARS)),
  };
  const withStatus = error as Error & {
    statusCode?: unknown;
    status?: unknown;
    body?: unknown;
    contentType?: unknown;
  };
  const statusCode = withStatus.statusCode ?? withStatus.status;
  if (typeof statusCode === 'number') {
    described.statusCode = statusCode;
  }
  if (typeof withStatus.body === 'string' && withStatus.body !== '') {
    described.responseBody = redactSecrets(
      truncate(withStatus.body, MAX_ERROR_CHARS),
    );
  }
  const cause = (error as Error & { cause?: unknown }).cause;
  if (cause instanceof Error && cause !== error) {
    described.cause = {
      name: cause.name,
      message: redactSecrets(truncate(cause.message, MAX_ERROR_CHARS)),
    };
  }
  return described;
}

export { isRecord, MAX_ERROR_CHARS, MAX_STRING_CHARS, safeString, truncate };
