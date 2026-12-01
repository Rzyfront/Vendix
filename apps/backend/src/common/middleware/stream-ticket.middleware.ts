import { Injectable, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { StreamTicketService } from '../../domains/auth/stream-ticket.service';

export const STREAM_TICKET_QUERY_PARAM = 'stream_ticket';

/**
 * Removes a single query parameter from a relative URL while keeping the path,
 * remaining query parameters, and optional fragment intact.
 */
export function stripQueryParam(url: string | undefined, param: string): string {
  if (!url) return '';
  const hashIndex = url.indexOf('#');
  const withoutHash = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : '';

  const queryIndex = withoutHash.indexOf('?');
  if (queryIndex < 0) return url;

  const pathname = withoutHash.slice(0, queryIndex);
  const rawQuery = withoutHash.slice(queryIndex + 1);
  if (!rawQuery) return `${pathname}${hash}`;

  const kept = rawQuery
    .split('&')
    .filter((segment) => {
      if (!segment) return false;
      const eqIndex = segment.indexOf('=');
      const rawKey = eqIndex >= 0 ? segment.slice(0, eqIndex) : segment;
      try {
        return decodeURIComponent(rawKey) !== param;
      } catch {
        return rawKey !== param;
      }
    });

  const nextQuery = kept.length > 0 ? `?${kept.join('&')}` : '';
  return `${pathname}${nextQuery}${hash}`;
}

/**
 * Atomically exchanges `?stream_ticket=` on GET requests for the stored Bearer
 * JWT and strips `stream_ticket` from `req.query`, `req.url`, and `req.originalUrl`
 * before downstream guards, interceptors, or exception filters can log it (QUI-1040).
 *
 * The injected JWT still goes through `JwtAuthGuard` and `JwtStrategy.validate()`
 * unchanged, so expiration, user status, roles, and store scope are never bypassed.
 */
@Injectable()
export class StreamTicketMiddleware implements NestMiddleware {
  constructor(private readonly streamTicketService: StreamTicketService) {}

  async use(req: Request, _res: Response, next: NextFunction): Promise<void> {
    const query = req.query as Record<string, unknown> | undefined;
    const hasQueryKey =
      !!query && Object.prototype.hasOwnProperty.call(query, STREAM_TICKET_QUERY_PARAM);
    const hasInUrl =
      typeof req.url === 'string' && req.url.includes(`${STREAM_TICKET_QUERY_PARAM}=`);

    if (!hasQueryKey && !hasInUrl) {
      next();
      return;
    }

    const rawTicket = hasQueryKey ? query[STREAM_TICKET_QUERY_PARAM] : undefined;

    if (query) {
      delete query[STREAM_TICKET_QUERY_PARAM];
    }
    if (typeof req.url === 'string') {
      req.url = stripQueryParam(req.url, STREAM_TICKET_QUERY_PARAM);
    }
    if (typeof req.originalUrl === 'string') {
      req.originalUrl = stripQueryParam(req.originalUrl, STREAM_TICKET_QUERY_PARAM);
    }

    if (
      req.method === 'GET' &&
      !req.headers.authorization &&
      typeof rawTicket === 'string' &&
      rawTicket.trim().length > 0
    ) {
      const jwt = await this.streamTicketService.consumeTicket(rawTicket);
      if (jwt) {
        req.headers.authorization = `Bearer ${jwt}`;
      }
    }

    next();
  }
}
