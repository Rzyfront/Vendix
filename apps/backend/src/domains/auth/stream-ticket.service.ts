import { Inject, Injectable, Logger } from '@nestjs/common';
import * as crypto from 'crypto';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { ErrorCodes, VendixHttpException } from '@common/errors';

export const STREAM_TICKET_TTL_SECONDS = 60;
export const STREAM_TICKET_KEY_PREFIX = 'sse:ticket:';

export interface StreamTicketResult {
  ticket: string;
  expires_in: number;
}

/**
 * Issues and atomically consumes ephemeral, single-use SSE stream tickets (QUI-1040).
 *
 * The raw opaque ticket is returned to the authenticated client once; Redis stores
 * only its SHA-256 digest (`sse:ticket:<sha256>`) mapped to the caller's Bearer JWT
 * for 60 seconds. Consumption uses atomic `GETDEL` so a ticket can never be replayed
 * and expires quickly if unused.
 */
@Injectable()
export class StreamTicketService {
  private readonly logger = new Logger(StreamTicketService.name);

  constructor(
    @Inject(REDIS_CLIENT)
    private readonly redis: Redis,
  ) {}

  hashTicket(rawTicket: string): string {
    return crypto.createHash('sha256').update(rawTicket).digest('hex');
  }

  async issueTicket(jwt: string): Promise<StreamTicketResult> {
    const trimmed = typeof jwt === 'string' ? jwt.trim() : '';
    if (!trimmed) {
      throw new VendixHttpException(ErrorCodes.AUTH_TOKEN_001);
    }

    const ticket = crypto.randomBytes(32).toString('base64url');
    const key = `${STREAM_TICKET_KEY_PREFIX}${this.hashTicket(ticket)}`;

    try {
      await this.redis.set(key, trimmed, 'EX', STREAM_TICKET_TTL_SECONDS);
    } catch (error) {
      this.logger.warn(
        `Unable to store SSE stream ticket in Redis: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new VendixHttpException(ErrorCodes.AUTH_STREAM_TICKET_UNAVAILABLE);
    }

    return {
      ticket,
      expires_in: STREAM_TICKET_TTL_SECONDS,
    };
  }

  async consumeTicket(rawTicket: string): Promise<string | null> {
    if (typeof rawTicket !== 'string') {
      return null;
    }
    const trimmed = rawTicket.trim();
    if (!trimmed) {
      return null;
    }

    const key = `${STREAM_TICKET_KEY_PREFIX}${this.hashTicket(trimmed)}`;

    try {
      const jwt = await this.redis.getdel(key);
      return typeof jwt === 'string' && jwt.length > 0 ? jwt : null;
    } catch (error) {
      this.logger.warn(
        `Unable to consume SSE stream ticket from Redis: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }
}
