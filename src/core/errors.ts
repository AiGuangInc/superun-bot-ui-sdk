export interface BotErrorDetails {
  operation: string;
  status?: number;
  code?: string | number;
  requestId?: string;
  retryable?: boolean;
  /** A write may have reached the server even though its response was lost. */
  outcome?: 'unknown' | 'rejected';
  cause?: unknown;
}

export class BotSdkError extends Error {
  readonly operation: string;
  readonly status?: number;
  readonly code?: string | number;
  readonly requestId?: string;
  readonly retryable: boolean;
  readonly outcome?: 'unknown' | 'rejected';

  constructor(message: string, details: BotErrorDetails) {
    super(message, { cause: details.cause });
    this.name = 'BotSdkError';
    this.operation = details.operation;
    this.status = details.status;
    this.code = details.code;
    this.requestId = details.requestId;
    this.retryable = details.retryable ?? false;
    this.outcome = details.outcome;
  }
}

export function sdkError(error: unknown, operation: string, retryable = false): BotSdkError {
  return error instanceof BotSdkError ? error : new BotSdkError(
    error instanceof Error ? error.message : String(error), { operation, retryable, cause: error },
  );
}
