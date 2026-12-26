import { ErrorCodes, VendixHttpException } from '../../../common/errors';

export type McpErrorCode = Extract<keyof typeof ErrorCodes, `MCP_${string}`>;

/** Rechazo de la dirección `/api/mcp`, con lo que la IA puede leer. */
export class McpHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: McpErrorCode | null,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }

  static of(code: McpErrorCode, retryAfterSeconds?: number): McpHttpError {
    const entry = ErrorCodes[code];
    return new McpHttpError(
      entry.httpStatus,
      code,
      entry.devMessage,
      retryAfterSeconds,
    );
  }
}

export const mcpException = (code: McpErrorCode): VendixHttpException =>
  new VendixHttpException(ErrorCodes[code]);
